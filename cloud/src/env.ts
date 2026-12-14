import type { Account } from "./account";
import type { Directory } from "./directory";
import type { LoginAttempt, LoginLimiter } from "./login";
import type { Mailer } from "./mail";
import type { RelayLoad } from "./relay-load";
import type { ServiceStatus } from "./status";
import type { Relay } from "./relay-worker";
import type { RelayBudget } from "./relay";
import type { Station } from "./station";
import type { TelemetryLimiter } from "./tracing";

export interface Env {
  ACCOUNTS: DurableObjectNamespace<Account>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  /** One per station, by its key: its presence socket, and whether it is enrolled (station.ts). */
  STATIONS: DurableObjectNamespace<Station>;
  /**
   * "primary": devices' events sockets and stations' presence sockets open on the Directory again, as before their own
   * objects (directory.ts `sockets`): the way back, deployed as a change of this variable alone. Unset: on their objects.
   */
  DIRECTORY_SOCKETS?: string;
  /** The stations' releases (scripts/release.sh). */
  RELEASES?: R2Bucket;
  CI_NATIVE_R2_ACCOUNT_ID?: string;
  /** The temporary S3 credential and its expiry. It can only put objects into the CI handoff prefix. */
  CI_NATIVE_R2_SIGNER?: string;
  /** Where the station's releases are read when the bucket has none of a file (releases.ts upstream): still.fail's
   * (https://app.still.fail/releases) for monoid's cloud, whose bucket holds its own apps' builds alone. */
  RELEASES_UPSTREAM?: string;
  /** Additional comma-separated base64 Ed25519 release public keys (tests / dev clouds). */
  STILLFAIL_RELEASE_KEYS?: string;
  /** In-memory cache TTL in seconds for changelog and release feeds on ServiceStatus (changelog.ts, status.ts). Unset: 300; "0" disables caching (for tests). */
  CHANGELOG_CACHE_SECONDS?: string;
  LOGINS: DurableObjectNamespace<LoginAttempt>;
  LOGIN_LIMITS: DurableObjectNamespace<LoginLimiter>;
  /** How many times the sign-ins an address may start (login.ts `LoginLimiter`: 10 a minute, 100 a day) the cloud allows:
   * set only by a local cloud for tests (test/dev.ts `LOGIN_LIMIT_TIMES`, the end to end's devices all signing in from
   * 127.0.0.1); unset, 1. */
  LOGIN_LIMIT_TIMES?: string;
  TELEMETRY_LIMITS: DurableObjectNamespace<TelemetryLimiter>;
  /** The web app's and the API's origin; every link the cloud makes is on it. */
  PUBLIC_ORIGIN: string;
  /** Older origins of the same (comma-separated): answered like PUBLIC_ORIGIN, never linked to (compat.ts). */
  PUBLIC_ORIGIN_ALIASES?: string;
  /** The other product's origins this cloud answers as that product (guests.ts): a JSON list of {origin, beta?,
   * google_client_id?, google_client_secret?}. */
  GUESTS?: string;
  /** Set on a cloud that moved into another: where its API's requests go (guests.ts `forward`), its releases still its own. */
  FORWARD_TO?: string;
  /** What a forwarding cloud and the one it forwards to both know (32 characters at least): a forwarded request says
   * its origin and client under it, and is taken as made there only with it (guests.ts `served`). */
  FORWARD_SECRET?: string;
  /** Set while its accounts move into another cloud, or another's into it (move.ts): every /v1/ call but the move's
   * answered 503 moving. */
  MOVING?: string;
  /** The admin's console's host (its /v1/ calls come here: see index.ts). */
  ADMIN_ORIGIN: string;
  /** Older origins of the console (comma-separated), answered like ADMIN_ORIGIN. */
  ADMIN_ORIGIN_ALIASES?: string;
  /**
   * The web app's test channel (https://app.youdid.wtf): the same API on another host, for the accounts the admin lets
   * in (`beta` in the console); unset, there is none (index.ts).
   */
  BETA_ORIGIN?: string;
  /** Additional HTTPS origins allowed to receive OAuth callbacks at `${origin}/oauth/callback` (comma-separated). Unset: none. */
  OAUTH_EXTRA_ORIGINS?: string;
  /** This cloud's own relay; defaults to PUBLIC_ORIGIN (whose /relay is the relay: relay-worker.ts). The others are the
   * cloud's list (relay-registry.ts), its operator's, never a var. */
  RELAY_URL?: string;
  /** The L4ES service workspaces connect their compute from (l4es.ts): its OAuth issuer, https://l4es.afk.surf by default. */
  L4ES_ORIGIN?: string;
  /** Monoid's OAuth client there, a confidential one (l4es.ts): its id and secret, secrets a deploy gives (deploy.py `l4es`). */
  L4ES_CLIENT_ID?: string;
  L4ES_CLIENT_SECRET?: string;
  /** "globalping": the relays are probed from China's networks every half hour (probes.ts). */
  RELAY_PROBES?: string;
  /** How loaded the relays are, for the console (relay-load.ts). */
  RELAY_LOAD: DurableObjectNamespace<RelayLoad>;
  /** What was last found of each service, for still.fail/status (status.ts). */
  SERVICE_STATUS: DurableObjectNamespace<ServiceStatus>;
  /** The pages still.fail/status checks, by what the page calls them (status.ts). Unset: none. */
  STATUS_PAGES?: Record<string, string>;
  /** The id of the GitHub repository whose issues labelled `incident` still.fail/status shows and whose releasing
   * workflows say a release is out (status.ts): its id, not its name, which a rename changes. Unset: none. */
  STATUS_REPO_ID?: string;
  /** still.fail's own relay process, in the relay's Worker (relay-worker.ts): its counters, read by the cron. Unset: not read. */
  RELAY?: DurableObjectNamespace<Relay>;
  /** Its budget (relay.ts), the day's traffic as it counts it: what says the day ran out once the process is stopped. Unset: not read. */
  RELAY_BUDGET?: DurableObjectNamespace<RelayBudget>;
  /** The OAuth client people sign in through: Google's, or OIDC_ISSUER's. Unset: only with an email (EMAIL) or Apple. */
  GOOGLE_CLIENT_ID: string;
  /** Its secret; another provider's public client (PKCE alone) has none. */
  GOOGLE_CLIENT_SECRET: string;
  /** Sign in with Apple (apple.ts): the Services ID (web OAuth client_id), Apple Developer Team ID, Key ID and .p8 PEM private key. Unset: no Apple sign-in. */
  APPLE_CLIENT_ID?: string;
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  APPLE_PRIVATE_KEY?: string;
  /** An OpenID provider in Google's place (https://auth.example.com, its discovery document under it): a self-hosted
   * cloud's (selfhost/README.md). Unset: Google. */
  OIDC_ISSUER?: string;
  /** What the sign-in page calls that provider (使用 {name} 继续). Unset: its host. */
  OIDC_NAME?: string;
  /** A claim of that provider's ID token saying someone's role there (monoid's console: `monoid_role`), which they
   * have in the workspaces open to its sign-in (Directory joinBySignIn): `owner` and `admin` as they are, any other a
   * member. Unset: they join as members, and a role given there stays. */
  OIDC_ROLE_CLAIM?: string;
  AUTH_SIGNING_KEY: string;
  /**
   * "1": a workspace lock's new `moved` entry is taken (src/directory/locks.ts `handover_disabled` otherwise). Only the
   * tests' cloud says so (test/harness.ts `allowMoved`, test/dev.ts for scripts/e2e-local.sh's moved rounds); never a
   * deployed cloud's var.
   */
  ALLOW_MOVED_FOR_TESTS?: string;
  ADMIN_TOKEN?: string;
  /**
   * Reads the console's bug reports, marks their status and replies to them, and nothing else (POST
   * /v1/admin/feedback/list, /v1/admin/feedback/<id>/status and /v1/admin/feedback/<id>/reply): the team's feedback
   * monitor's. Unset: nobody.
   */
  FEEDBACK_TOKEN?: string;
  /** The console admin's Google email (wrangler.jsonc; the tests and the dev cloud set their own). Unset: no admin. */
  ADMIN_EMAIL?: string;
  /** Cloudflare Access in front of the console's host (admin.ts accessAdmin): its team's domain
   * (https://<team>.cloudflareaccess.com) and the console's application's audience tag. Set, whoever Access lets through
   * is the console's admin, not ADMIN_EMAIL alone; unset (still.fail's), only ADMIN_EMAIL. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Ed25519 private JWK (JSON) that signs station grants. */
  GRANT_SIGNING_JWK: string;
  /** Optional 32-byte base64url FIPS 204 ML-DSA-87 seed published alongside GRANT_SIGNING_JWK for PQ offline credentials & relay tokens. */
  GRANT_MLDSA87_SEED?: string;
  /** The Google Cloud service account (its JSON) that writes traces and logs to its project (tracing.ts); without it nothing is sent. */
  GCP_TELEMETRY?: string;
  /** still.fail cloud's VAPID key for Web Push (webpush.ts): the P-256 public point and private scalar, base64url. Without them there is no Web Push. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** Who push services may write to about it (a mailto:); PUBLIC_ORIGIN if unset. */
  VAPID_SUBJECT?: string;
  /** The Firebase project's service account (its JSON) that sends to the Android app (fcm.ts). Without it there is no FCM. */
  FCM_SERVICE_ACCOUNT?: string;
  /** The other product's Firebase projects' service accounts (one's JSON, or a list): its Android apps' tokens are sent by those (fcm.ts). */
  FCM_SERVICE_ACCOUNT_MORE?: string;
  /** The team's APNs key that sends to the iOS app (apns.ts): JSON { keyId, teamId, key (the .p8's PEM), topic? }. Without it there is no APNs. */
  APNS_KEY?: string;
  /** The other product's iOS apps' APNs keys (one's JSON, or a list), each with its topic (apns.ts). */
  APNS_KEY_MORE?: string;
  /** The accounts that sign in with an email and a password (password.ts): a JSON list of {email, password, name?}, App Store review's. Unset: none. */
  REVIEW_ACCOUNTS?: string;
  /** Cloudflare Email Service's send_email binding (wrangler.jsonc), which sends the sign-in codes (mail.ts). */
  EMAIL?: Mailer;
  /** The address the codes come from (its domain onboarded for sending). Unset, or without EMAIL: nobody signs in with
   * an email, and a sign-in goes straight to Google, as before there was another way. */
  EMAIL_FROM?: string;
}
