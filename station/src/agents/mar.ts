import { createHash } from "node:crypto";
import { join } from "node:path";
import { startEnv } from "../ops/agent-env.ts";
import { applyGitIdentityEnv } from "../ops/git-identity.ts";
import { MAR_SCRUBBED, probeMar } from "./mar-bin.ts";
import { marBinding, type MarSubscription } from "./mar-execution.ts";
import { OwnProcessDriver, OwnProcessSession, type Events, type Replayed, type TurnState } from "./own-process.ts";
import { accessKind } from "./profiles.ts";
import { runnerId } from "./process.ts";
import type { RunnerInfo } from "./runner.ts";
import { credentialLeaseExpired, uuid, type CredentialLease, type OpenOptions } from "./runtime.ts";

type Json = any;
type Turn = TurnState & { prompted: boolean; host_turn_id: string };
// Revisit a failed or still-short grant after five minutes.
export function marRenewalDelay(now: number, expiry?: number | null) {
  const target = (expiry ?? 0) - now - 3_600_000;
  return target > 0 ? target : 300_000;
}

type Binding = Awaited<ReturnType<typeof marBinding>>;
type Snapshot = { runtime: "mar"; id: string; runner: string; turn: Turn; live: Json; tools: string | null; config_revision: number; settings?: string };

export class MarDriver extends OwnProcessDriver<MarSession> {
  readonly root: string;
  private readonly subscription?: MarSubscription;

  constructor(options: { data: string; subscription?: MarSubscription }) {
    super(options.data);
    this.root = join(options.data, "transcripts", "mar");
    this.subscription = options.subscription;
  }

  runtime() { return "mar" as const; }
  hosting() { return { kind: this.runtime() }; }
  renew(o: OpenOptions) { return this.subscription?.(o.profile); }
  binding(o: OpenOptions) { return marBinding(this.data, o, this.subscription); }

  async open(o: OpenOptions, events: Events) {
    const cli = await probeMar();
    if (!cli) throw new Error("Install Monoid Agent Runtime with monoid-rpc/1 support");
    const session = new MarSession(this, o, events);
    const env = applyGitIdentityEnv(startEnv(MAR_SCRUBBED), o.gitIdentity);
    if (o.tmpDir) env.TMPDIR = o.tmpDir;
    await this.start(session, o, cli.program, ["monoid-rpc"], env);
    try {
      await session.open();
      return session;
    } catch (e) {
      await session.dispose();
      throw e;
    }
  }

  protected handedOver(o: OpenOptions, snapshot: Snapshot, info: RunnerInfo, events: Events) {
    if (snapshot.runtime !== "mar" || !snapshot.id || info.id !== runnerId("mar", o.key) || (o.resume && o.resume !== snapshot.id)) {
      throw new Error("MAR handover identity mismatch");
    }
    return new MarSession(this, o, events, snapshot);
  }

  protected crashed(o: OpenOptions, _replay: Replayed, _info: RunnerInfo, events: Events) {
    return new MarSession(this, o, events);
  }
}

export class MarSession extends OwnProcessSession<Turn> {
  private mar: MarDriver;
  private options: OpenOptions;
  private revision = 0;
  private lease: CredentialLease | null = null;
  private last = 0n;
  private consumed = 0n;
  private current = "";
  private barrier = Promise.resolve();
  private selection = "";
  private settings = "";
  private recovered = false;
  private grantExpiresAt?: number;
  private stopRenewal?: () => void;

  private scheduleRenewal(expiry?: number | null) {
    this.stopRenewal?.();
    if (this.turn.closed || this.proc.handed() || this.options.profile.runtime !== "codex" || accessKind(this.options.profile) !== "subscription") return;
    // timer: refresh a long-running Codex grant before its access file expires
    const delay = marRenewalDelay(this.driver.fibers.now(), expiry);
    this.stopRenewal = this.driver.fibers.after(Math.min(delay, 2147483647), async () => {
      if (this.turn.closed || this.proc.handed() || !this.busy()) return;
      try {
        const grant = await this.mar.renew(this.options);
        this.grantExpiresAt = grant?.expiresAt;
        this.scheduleRenewal(this.grantExpiresAt);
      } catch { this.scheduleRenewal(); }
    });
  }

  constructor(driver: MarDriver, o: OpenOptions, events: Events, snapshot?: Snapshot) {
    const id = snapshot?.id ?? o.resume ?? "";
    super(driver, id, { busy: false, prompted: false, aborting: false, host_turn_id: "", ...snapshot?.turn, closed: false }, events, snapshot?.live ?? { session_id: id });
    this.mar = driver;
    this.options = o;
    this.current = this.turn.host_turn_id;
    this.revision = snapshot?.config_revision ?? 0;
    this.settings = snapshot?.settings ?? "";
    this.toolsUrl = o.mcpUrl || snapshot?.tools || null;
  }

  private rpc(method: string, params: Json = {}, ms?: number): Promise<Json> {
    if (this.turn.closed || this.proc.handed()) return Promise.reject(new Error("MAR session unavailable"));
    const id = uuid();
    const answer = this.waiting.wait(id, m => m.error || !m.result ? new Error("MAR refused " + method) : null, "MAR did not answer " + method, ms);
    this.proc.write(JSON.stringify({ id, method, params }));
    return answer.then(m => m.result);
  }

  protected heard(line: string) {
    const m = JSON.parse(line);
    if (m.event === "live") {
      if (this.turn.closed || this.proc.handed()) return;
      void this.rpc("status").then(s => this.watermarks(s)).catch(() => {
        if (!this.turn.closed && !this.proc.handed()) this.endProcess("MAR status unavailable");
      });
    } else {
      this.waiting.answer(m.id, m);
    }
  }

  private watermarks(status: Json) {
    const last = BigInt(status.last_input_receipt?.input_id ?? 0);
    const consumed = BigInt(status.last_consumed_input_id ?? 0);
    if (last > this.last) this.last = last;
    if (consumed > this.consumed) this.consumed = consumed;
  }

  private reconcile(s: Json) {
    if (s.protocol_version !== 1 || !s.session_id || (this.sessionId && this.sessionId !== s.session_id) ||
        s.binding?.workspace !== this.options.cwd || s.binding.profile_id !== this.options.profile.id ||
        !Number.isSafeInteger(s.config_revision) || s.config_revision < this.revision) {
      throw new Error("MAR session binding mismatch");
    }
    this.named(s.session_id);
    this.revision = s.config_revision;
    this.current = s.active_turn?.host_turn_id ?? "";
    this.watermarks(s);
    this.turn.busy = !!this.current;
    this.turn.prompted = false;
    this.turn.host_turn_id = this.current;
    this.liveState = { session_id: this.id(), seq: s.last_event_seq };
    this.selection = s.binding.model + "/" + s.binding.protocol;
  }

  async open() {
    const o = this.options;
    const common = { data_dir: this.mar.root, workspace: o.cwd, end_confirmation: false };
    if (o.resume) {
      this.reconcile(await this.rpc("open", { ...common, session_id: o.resume, recover_only: true }));
      this.recovered = true;
      return;
    }
    const binding = await this.mar.binding(o);
    this.reconcile(await this.rpc("open", { ...common, ...binding.params }));
    this.lease = binding.lease;
    this.grantExpiresAt = binding.grantExpiresAt;
    this.settings = this.fingerprint(binding);
  }

  async adopted() {
    const was = this.busy();
    this.reconcile(await this.rpc("status"));
    if (!was && this.busy()) this.events({ type: "turnStarted" });
    // The station adopts runners before opening the tools socket. Keep
    // the live binding through that interval and refresh before new work.
    if (!this.options.mcpUrl && !this.options.textOnly) this.recovered = true;
    else await this.refresh(this.options);
    if (this.busy()) this.scheduleRenewal(this.grantExpiresAt);
    await super.adopted();
  }

  private fingerprint({ params: p }: Binding) {
    const e = p.execution;
    return createHash("sha256").update(JSON.stringify([e.model, e.protocol, e.thinking, p.context_cap, p.mcp_servers, p.system_prompt, p.text_only, p.no_local_tools, p.host_isolated, e.base_url, e.auth, e.headers])).digest("hex");
  }

  private needsGrant() {
    const expiry = this.grantExpiresAt;
    return expiry != null && expiry - this.driver.fibers.now() <= 300000;
  }

  private async apply(o: OpenOptions, binding: Binding) {
    const exec = binding.params.execution;
    const selection = exec.model + "/" + exec.protocol;
    const reason = selection !== this.selection || this.options.effort !== o.effort || this.options.context !== o.context ? "model_change" : "credential_refresh";
    const settings = this.fingerprint(binding);
    if (this.recovered || settings !== this.settings) {
      const result = await this.rpc("retune", { reason, ...binding.params });
      if (!Number.isSafeInteger(result.config_revision) || result.config_revision <= this.revision) throw new Error("MAR retune was not committed");
      this.revision = result.config_revision;
    }
    this.grantExpiresAt = binding.grantExpiresAt;
    this.selection = selection;
    this.settings = settings;
    this.lease = binding.lease;
    this.options = o;
    this.recovered = false;
  }

  private refresh(o: OpenOptions) {
    const next = this.barrier.then(async () => this.apply(o, await this.mar.binding(o)));
    this.barrier = next.catch(() => {});
    return next;
  }

  retune(o: OpenOptions) {
    if (o.profile.id !== this.options.profile.id || o.cwd !== this.options.cwd) return false;
    return this.refresh(o).then(() => true, () => false);
  }

  credentialLease() { return this.lease; }
  outlived() { return credentialLeaseExpired(this.lease, this.driver.fibers.now(), 0); }
  signInExpired() { return this.outlived(); }
  runningTurnId() { return this.busy() ? this.current : null; }

  private async input(method: "prompt" | "steer" | "compact", text: string) {
    try {
      await this.barrier;
      if (method === "steer") {
        if (this.turn.closed || !this.busy() || !this.current) return false;
      } else {
        this.startable();
        if (this.recovered || this.needsGrant()) await this.refresh(this.options);
        this.current = uuid();
        this.turn.host_turn_id = this.current;
        this.turn.busy = true;
        this.turn.prompted = true;
        this.proc.tell("begin");
        this.scheduleRenewal(this.grantExpiresAt);
      }
      const host_turn_id = this.current;
      const input_id = method === "compact" ? "" : String(++this.last);
      const params = method === "compact" ? { host_turn_id } : {
        host_turn_id, input_id, request_id: this.id() + "/" + input_id,
        content_hash: createHash("sha256").update(text).digest("hex"), text,
      };
      const result = await this.rpc(method, params);
      if (method === "steer" && result.accepted === false && result.code === "not_running") return false;
      if (result.accepted !== true) throw new Error("MAR did not acknowledge input");
      return true;
    } catch (e) {
      if (!this.turn.closed && !this.proc.handed()) this.endProcess("MAR input could not be confirmed");
      throw e;
    }
  }

  async prompt(text: string) { await this.input("prompt", text); }
  async compact() { await this.input("compact", ""); }
  steer(text: string) { return this.input("steer", text); }

  protected cancel() {
    if (this.current) void this.rpc("cancel", { host_turn_id: this.current }).catch(() => {});
  }

  async backgroundTools() {
    if (this.runningTurnId()) await this.rpc("background_tools", { host_turn_id: this.current });
  }

  protected exited(said: string) {
    this.stopRenewal?.();
    return super.exited(said, "");
  }

  async dispose() {
    this.stopRenewal?.();
    if (!this.turn.closed) await this.rpc("shutdown", { grace_ms: 0 }, 5000).catch(() => {});
    await super.dispose();
  }

  snapshot() {
    this.stopRenewal?.();
    const frozen = this.handOver();
    const turn = frozen?.turn ?? this.turn;
    return {
      runtime: "mar", id: this.id(), runner: this.proc.info.id,
      turn: { busy: !!turn.busy, prompted: !!turn.prompted, aborting: !!turn.aborting, host_turn_id: turn.host_turn_id || (turn.busy ? this.current : "") },
      live: frozen?.live ?? this.liveState, config_revision: this.revision, settings: this.settings, tools: this.toolsUrl,
    };
  }
}
