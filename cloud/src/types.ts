// What the account API returns; shared with the web app, so no runtime imports here.
export type Role = "owner" | "admin" | "member";

export interface UserView { sub: string; email: string; name: string; picture: string }
/** The signed-in account, as `/v1/me` has it: `beta` only when the admin let it into the test channel; `own_picture` only
 * when `picture` is one it put up for itself (PUT /v1/me/picture), not its sign-in's; `console` only when asked on the
 * console's host (ADMIN_ORIGIN), which serves no workspace's calls (index.ts CONSOLE_CALLS). */
export interface MeView extends UserView { beta?: true; own_picture?: true; console?: true }
/** `relays`: the workspace's own relays, used besides still.fail's (absent from a cloud from before them). `ways_off`: the
 * ways its devices do not go to its stations (relay URLs, `lan`, `tailnet`, `direct`), only when some are turned off.
 * `hub_url`: Monoid Hub WebSocket URL when this workspace is enabled for Hub in the admin console. */
export interface WorkspaceSummary { id: string; name: string; emoji?: string; icon?: string; role: Role; created_at: number; stations: number; members: number; relays?: string[]; ways_off?: string[]; hub_url?: string }
/** One way a workspace's devices reach its stations, on or turned off: a relay (still.fail's, `name` as still.fail calls
 * it; or the workspace's own, `own`), or a kind of way that is no relay (`id` the kind). */
export interface WayView { id: string; kind: "relay" | "lan" | "tailnet" | "direct"; name?: string; own?: true; on: boolean }
/**
 * last_seen: when it last connected to still.fail cloud or left it (whether it is up, each device finds out over the mesh).
 * name, emoji, icon, enrolled_*: in this workspace. joined: the station is in another workspace too, which it joined
 * first (its home, whose owners and admins manage the machine); absent where this is its home.
 */
export interface StationView { id: string; name: string; emoji: string | null; icon?: string | null; enrolled_at: number; enrolled_by: string; last_seen: number | null; version: string | null; joined?: true }
/** A rig (a station that only runs tasks): a machine that only runs what the workspace's stations send it, its person's (`owner`, who added it). */
export interface RigView { id: string; name: string; enrolled_at: number; owner: string; owner_email: string; owner_name: string; last_seen: number | null; version: string | null }
export interface MemberView extends UserView { role: Role; added_at: number }
export interface InvitationView { id: string; role: Role; email: string | null; created_by: string; expires_at: number }
/** An invitation waiting for the signed-in account's email. */
export interface PendingInvitation { id: string; workspace: string; name: string; role: Role; inviter: string; expires_at: number }
/** An email added to a workspace whose account has not signed in yet: a member from its first sign-in on. */
export interface AddedView { email: string; role: Role; added_by: string; added_at: number }
/** What changed of a workspace's view, as its `workspace` event tells it (directory.ts `#told`): its lists by their
 * entries' keys (members by `sub`, stations, rigs and invitations by `id`, added by `email`). */
export interface ViewTold { set?: Record<string, unknown>; unset?: string[]; put?: Record<string, unknown[]>; gone?: Record<string, unknown[]> }
/** An owner of a workspace, shown alongside station workspace memberships so managers know who owns each workspace. */
export interface WorkspaceOwnerView { name: string; email: string }
/** One workspace a station (full or tasks-only rig) belongs to, as managers see it in `WorkspaceView.station_memberships`. */
export interface StationMembershipItem {
  workspace_name: string;
  home: boolean;
  here?: true;
  owners: WorkspaceOwnerView[];
}
/** Every workspace a shared station of this workspace belongs to, home first. Single-workspace stations are omitted. */
export interface StationMembershipsEntry { id: string; workspaces: StationMembershipItem[] }
/** rev: the version of what the view says alike to every member (directory.ts `#told`), once a change was told so. */
export interface WorkspaceL4es { url: string; org_id: number; org_name: string; token_prefix: string; updated_at: number }
/** A station still.fail runs for the workspace at its connected provider (directory/l4es.ts): `station` once it enrolled. */
export interface ManagedStationView { id: string; provider: "l4es"; name: string; size: "standard" | "large"; station?: string; /** A create went wrong and what it may have made at L4ES is not deleted yet: delete it again. */ failed?: true; created_at: number }

export interface WorkspaceView { l4es?: WorkspaceL4es; /** Absent with none. */ managed?: ManagedStationView[]; rev?: number; id: string; name: string; emoji?: string; icon?: string; role: Role; created_at: number; members: MemberView[]; stations: StationView[]; /** Absent with none (and from a cloud before them). */ rigs?: RigView[]; /** Manager-only, computed live on GET alone (never in mutation responses or pushed events): workspaces each shared station/rig in this workspace belongs to, with each workspace's owners. */ station_memberships?: StationMembershipsEntry[]; invitations: InvitationView[]; added: AddedView[]; relays?: string[]; ways_off?: string[]; /** Every way, on or off (setWay). */ ways?: WayView[]; lock?: LockHead | null; /** In security mode now: a lock not turned off. */ locked?: true; lock_requests?: number }

/** How far the workspace's lock goes as the cloud keeps it: null, none. */
export interface LockHead { seq: number; hash: string; genesis: string }
/** A device that asked for a member credential in a workspace: its endpoint, and (a newer client) its base key, which
 * proved it holds the endpoint. What turning the lock on lists for its owner to check. */
export interface DeviceView { sub: string; email: string; device: string; base: string | null; kind: string | null; label: string | null; first_seen: number; last_seen: number }
/** A device waiting to be confirmed into a locked workspace. */
export interface LockRequestView { base: string; sub: string; email: string; kind: string; label: string; sign_key: string | null; endpoints: string[]; code: string; created_at: number }

/** What `/v1/events` pushes: what changed, for the device to refetch. `release`: a release is out (its feeds read
 * again); `relays`: still.fail's own relay's counters were sampled (the operator's 中继 page reads them again).
 * `workspace` with `lock`: only its lock moved on (the view's `lock` and `locked` as they are now), nothing to refetch
 * for a device that reads the lock of its stations; one from before refetches as for any change. `workspace` with
 * `requests`: only its requests to be let in changed (`/lock/requests`, which apps from before ask and drop), nothing
 * a device of today reads; one from before refetches. */
export type AccountEvent =
  /** `entry`: the account's own entry of a workspace it stays in, as its `/v1/me` lists it now (a device holding the
   * list puts it in place, reading nothing); without, the list read again. */
  | { type: "workspaces"; entry?: WorkspaceSummary }
  /** `rev`: the view's version before the change and after (WorkspaceView `rev`), and what changed between (`set` its
   * fields put, `unset` those gone, `put` its lists' entries put, `gone` their keys taken out, ViewTold): a device
   * holding the version before patches it, reading nothing; without, or another version held, the view read again. */
  | ({ type: "workspace"; id: string; lock?: { head: LockHead | null; locked: boolean }; requests?: true; rev?: [number, number] } & ViewTold)
  /** The account's own personal lock moved on or was replaced (GET /v1/me/personal-lock). */
  | { type: "personal_lock"; head: LockHead | null }
  | { type: "release" }
  | { type: "relays" }
  /** The operator's console's lists changed (`/v1/admin/users`, `/workspaces`, `/invite-codes`, `/feedback`): those read
   * again. Told only to the accounts that opened the console in the last week (directory.ts `noteOperator`). */
  | { type: "admin"; lists: AdminList[] }
  /** The team or someone of the chat replied on a bug report from a chat of the workspace: its replies read again (GET /v1/workspaces/<id>/feedback). */
  | { type: "feedback"; workspace: string };

/** The operator's console's lists (AccountEvent `admin`). */
export type AdminList = "users" | "workspaces" | "invite-codes" | "feedback" | "audit" | "keys" | "hub" | "hub/load" | "client-metrics";

/** How Monoid Hub rollout is controlled from the admin console. */
export type AdminHubMode = "off" | "allowlist" | "all";

/** Public ML-DSA-87 verification key exposed at `/.well-known/monoid-hub-keys` for Monoid Hub nodes. */
export interface HubPublicKeyEntry {
  kid: string;
  alg: "ML-DSA-87";
  use: "sig";
  public_key: string;
}

/** Monoid Hub configuration managed in the admin console (`GET /v1/admin/hub`). Never exposes the signing seed. */
export interface AdminHubConfig {
  url: string;
  mode: AdminHubMode;
  key_id: string;
  public_key: string;
  cloud_url: string;
  prev_key_id: string | null;
  prev_expires_at: number | null;
  enabled_workspaces: number;
  updated_at: number;
  updated_by: string;
}

/** Orthogonal least-privilege scopes for Admin API keys (`sfa_`). */
export type AdminKeyScope =
  | "read"
  | "feedback"
  | "users"
  | "users:block"
  | "workspaces:provision"
  | "workspaces:admin"
  | "infra"
  | "*";

/** An Admin API key listed in the console (never includes the secret or its hash). Times in seconds. */
export interface AdminKeyView {
  id: string;
  name: string;
  prefix: string;
  scopes: AdminKeyScope[];
  created_by: string;
  created_by_email: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

/**
 * A workspace's provisioning key (GET /v1/workspaces/{ws}/provision-keys): what a console holds to enroll the stations
 * of machines it makes for that workspace, with no one there to press Connect each time. The key itself is shown once,
 * when made; it works while its maker still manages the workspace, until revoked or expired. Times in seconds.
 */
export interface ProvisionKeyView {
  id: string;
  workspace: string;
  name: string;
  prefix: string;
  created_by: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** What an operator of the console changed (GET /v1/admin/audit): who, what, of what. Times in seconds. */
export interface AdminAuditEntry {
  id: string;
  created_at: number;
  /** The operator's email, `admin-token` (scripts with ADMIN_TOKEN) or `feedback-monitor` (FEEDBACK_TOKEN). */
  actor: string;
  /** What was done (`user.beta`, `code.create`, `feedback.reply`, `relay.token`…). */
  action: string;
  /** What it was done to: an email, a workspace's name, a code, FB-<n>, a relay's name. */
  target: string;
  /** What else it said (`on`, `off`, a status, limits). */
  detail: string;
}

/** What a station's presence socket is told besides its state: a release is out (its feed, and its reporters' fixed
 * reports, read again); the models' catalog changed (read again); a workspace member's personal lock changed
 * (stateless wakeup hint: station fetches authoritative entries from Account DO via `person_lock.get`). */
export type StationEvent =
  | { type: "release" }
  | { type: "models"; etag: string }
  | { type: "person_lock"; sub: string };

// ── the operator's console (/v1/admin/*, the admin account only) ──────────

/**
 * How someone got in: the admin, a code, the admin's say (`granted`), an invitation, a member from before codes existed,
 * creating a workspace on the free plan, or three referrals counted (`referral`, the standard plan).
 */
export type Admission = "admin" | "code" | "granted" | "invitation" | "early" | "free" | "referral";
/** Which plan an account, or a workspace (its creator's), is on (directory.ts PLANS). */
export type PlanName = "free" | "standard" | "beta" | "admin";
export interface AdminUser extends UserView {
  created_at: number;
  /** When they last signed in or opened still.fail (its events socket); null before this was recorded. */
  last_seen: number | null;
  /** null: signed in but not let in yet (no workspace, no code, no invitation). */
  admission: Admission | null;
  workspaces: { id: string; name: string; role: Role }[];
  /** Let into the test channel (app.youdid.wtf). Missing from a cloud from before it. */
  beta?: boolean;
  /** Whether they are on the standard plan (create up to 5 workspaces of 5 people); `creator`: kept it by having made one (before the free plan). Missing from a cloud from before. */
  may_create?: boolean;
  /** Its plan, as what it makes is capped by (accountCaps): `beta` while let into the test channel, else may_create as
   * a plan. Missing from a cloud from before; creator is false from the free plan on. */
  plan?: PlanName;
  creator?: boolean;
  /** Blocked by the admin from the console. Missing from a cloud from before. */
  blocked?: boolean;
}
/** Rights the admin gave an email nobody has signed in with yet: the account it signs in with first has them. */
export interface AdminPending {
  email: string;
  beta: boolean;
  may_create: boolean;
  added_at: number;
}
export interface AdminWorkspace {
  id: string;
  name: string;
  created_at: number;
  created_by: UserView | null;
  /** Each with when they last came (missing from a cloud from before). */
  members: (MemberView & { last_seen?: number | null })[];
  stations: StationView[];
  invitations: (InvitationView & { inviter: string })[];
  /** How many people it may hold. Missing from a cloud from before. */
  seats?: number;
  /** How many full stations it may hold. Missing from older clouds. */
  station_seats?: number;
  /** How many tasks-only stations (rigs) it may hold. Missing from older clouds. */
  rig_seats?: number;
  /** Older clouds said this when the free plan had no station limit. */
  stations_unlimited?: true;
  /** Its creator's plan, or `enterprise`: limits of its own, the admin made it for a company. Missing from a cloud from before. */
  plan?: PlanName | "enterprise";
  /** Emails added that have not signed in yet (a company's owners, at first). Missing from a cloud from before. */
  added?: AddedView[];
  /** Whether the admin may put a station in it: made for a company, none of its owners signed in yet. */
  enrollable?: boolean;
  /** Its machines that only run tasks (each its member's), apart from its stations. None said with none. */
  rigs?: RigView[];
  /** Whether this workspace is on the Monoid Hub allowlist (admin console). */
  hub_enabled?: boolean;
  l4es?: WorkspaceL4es;
}
/** What a bug report is about (feedback.ts). */
export type FeedbackArea = "station" | "web" | "android" | "desktop" | "slack" | "cloud" | "unknown";
export type FeedbackStatus = "new" | "triaged" | "fixed" | "wontfix";
/** A bug report about still.fail itself, as the console lists it (/v1/admin/feedback). Times in seconds. */
export interface AdminFeedback {
  id: string;
  /** Counts up from 1: what the reporter was told (FB-<number>). */
  number: number;
  /** The host it came on: app.still.fail (stable) or the test channel's. */
  channel: "stable" | "beta";
  /** The station that sent it (its agent, for the person it works for), with its name and workspace, or null. */
  station: { id: string; name: string } | null;
  workspace: { id: string; name: string } | null;
  /** The signed-in account that sent it, or null. */
  account: { sub: string; email: string; name: string } | null;
  title: string;
  /** What happened, what was expected, how to get there: Markdown, as the agent wrote it and the person agreed to. */
  body: string;
  area: FeedbackArea;
  /** Who it is from, as the agent knew them (a name and where they said it). */
  reporter: string;
  /** What the station added: its version, runtime, the session and thread, trace ids. */
  context: Record<string, unknown> | null;
  logs: string | null;
  /** Whether it came with logs: the console's list says this and leaves `logs` out (a report's own page reads them). */
  has_logs?: boolean;
  status: FeedbackStatus;
  /** The version its fix came in (the changelog's `Fixes: FB-<n>`), and when its station told the reporter; null before. Missing from a cloud from before. */
  fixed_in?: number | null;
  told_at?: number | null;
  created_at: number;
  /** Moves with a status, a fix or a reply either way: what the feedback monitor watches. */
  updated_at: number;
  /** The replies on it, oldest first: the team's and the reporter's (feedback.ts). Missing from a cloud from before. */
  replies?: FeedbackReply[];
}

/** A reply on a bug report: the team's (the console's admin, or the feedback monitor), or its reporter's agent's. */
export interface FeedbackReply {
  id: string;
  from: "team" | "reporter";
  /** The admin's email or `feedback-monitor`; of the reporter's side, `session:<key>` (its agent, feedback_reply) or `account:<sub>` (a person, in the app). */
  by: string;
  text: string;
  created_at: number;
  /** A team's reply: whether a device of the chat's workspace has it yet (it is shown there, never given to an agent). null: the reporter's. */
  delivery: "pending" | "delivered" | null;
  delivered_at: number | null;
}

/**
 * A bug report sent from a chat of a workspace that the team replied on, as its members' apps show it in that chat
 * (GET /v1/workspaces/<id>/feedback): which chat (its station and session), and the replies of both sides.
 */
export interface WorkspaceFeedback {
  id: string;
  number: number;
  title: string;
  station: string;
  session: string;
  thread: string | null;
  /** Oldest first. `name`: the person's, for a person's reply; the team's and an agent's say none. */
  replies: { id: string; from: "team" | "person" | "agent"; name: string; text: string; created_at: number }[];
}

export interface InviteCodeView {
  code: string;
  note: string;
  /** Whoever redeems it is let into the test channel too. Missing from a cloud from before. */
  beta?: boolean;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  used_at: number | null;
  used_by: UserView | null;
  /** The workspace it created (null once that was deleted). */
  workspace: { id: string; name: string } | null;
}
