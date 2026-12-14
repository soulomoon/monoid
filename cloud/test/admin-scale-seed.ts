// A cloud of a given size for the console's pages (admin-scale.test.ts, and its timings): people, workspaces with
// their members, stations (one in several workspaces), rigs, invitations and emails added, codes in every state,
// emails given rights, bug reports with replies both ways, and counted referrals. Made up from a seed, the same each
// run, with what the console's filters, sorts and search tell apart: times on the same second, nobody seen, accounts
// gone, names in several scripts and cases (Σ at a word's end, İ), versions old and new.
type Sql = { exec(query: string, ...bindings: unknown[]): unknown };

export type ScaleSpec = { users: number; workspaces: number; codes: number; pending: number; feedback: number; seed?: number; /** Said in every id, so a second seed adds to the first. */ tag?: string };

const DAY = 86_400;

/** mulberry32: numbers in [0, 1) from a seed. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = ["Bob Lee", "王一凡", "陈晨", "Mia Zhang", "李雷", "Zoe Ma", "ΟΔΥΣΣΕΑΣ", "İlkay", "Ana-María", "", "o'Brien", "Jürgen Groß", "Ⅻ Club", "zoë"];
const WORDS = ["Acme", "研发", "Lab", "增长", "ΣΟΦΙΑΣ", "Studio", "Ops", "İnfra", "data", "Beta Team", "星河"];
const VERSIONS = ["0.1.9800", "0.1.9910", "0.1.9911", "0.1.9911", "2.1.9"];
const ADMITTED = [null, null, "code", "granted", "invitation", "free", "referral"];

export function seedScale(sql: Sql, now: number, spec: ScaleSpec): void {
  const r = random(spec.seed ?? 7);
  const tag = spec.tag ?? "";
  const pick = <T>(list: readonly T[]): T => list[Math.floor(r() * list.length)]!;
  const chance = (p: number) => r() < p;
  // (a time some share: whole hours now and then)
  const ago = (days: number) => (chance(0.3) ? now - Math.floor((r() * days * DAY) / 3600) * 3600 : now - Math.floor(r() * days * DAY));
  const subs: string[] = [];
  for (let i = 0; i < spec.users; i++) {
    const sub = `scale${tag}-u${String(i).padStart(6, "0")}`;
    subs.push(sub);
    const name = `${pick(NAMES)}${chance(0.5) ? ` ${i}` : ""}`;
    const email = `user${tag}${i}@${pick(["example.test", "ACME.cn", "studio.io"])}`;
    // (as an account signing in writes it: workspaces.ts upsertUser)
    sql.exec("INSERT INTO users (sub, email, email_lower, name, picture, created_at, last_seen, admitted, beta, blocked) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?)",
      sub, email, email.toLowerCase(), name, ago(120), chance(0.2) ? null : ago(60), pick(ADMITTED), chance(0.2) ? 1 : null, chance(0.05) ? 1 : null);
  }
  const someone = () => (chance(0.05) ? `gone-${Math.floor(r() * 1000)}` : pick(subs));
  const ws: string[] = [];
  let station = 0;
  const stations: string[] = [];
  for (let i = 0; i < spec.workspaces; i++) {
    const id = `WS${tag}${String(i).padStart(24, "0")}`;
    ws.push(id);
    const enterprise = chance(0.1);
    sql.exec("INSERT INTO workspaces (id, name, created_by, created_at, max_members, max_stations, hub_enabled) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, `${pick(WORDS)} ${pick(WORDS)} ${i}`, someone(), ago(120), enterprise ? 1 + Math.floor(r() * 5) : null, enterprise ? 64 : null, chance(0.1) ? 1 : null);
    const members = new Set<string>();
    for (let n = Math.floor(r() * 7); n > 0; n--) members.add(someone());
    let first = true;
    for (const sub of members) {
      sql.exec("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, ?, ?, ?)", id, sub, first ? "owner" : pick(["admin", "member", "member"]), ago(120));
      first = false;
    }
    for (let n = Math.floor(r() * 4); n > 0; n--) {
      // (one in several workspaces now and then: one machine)
      const shared = stations.length > 0 && chance(0.15);
      const sid = shared ? pick(stations) : `st${tag}${String(station++).padStart(6, "0")}`;
      if (!shared) {
        stations.push(sid);
        sql.exec("INSERT INTO stations (id, last_seen, version) VALUES (?, ?, ?)", sid, chance(0.15) ? null : ago(14), chance(0.1) ? null : pick(VERSIONS));
      }
      sql.exec("INSERT OR IGNORE INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, ?, ?, ?, ?)",
        id, sid, `${pick(WORDS)}-${sid}`, ago(120), someone(), chance(0.2) ? 1 : null);
    }
    if (chance(0.3)) sql.exec("INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES (?, ?, ?, 'member', ?, ?, ?)", `inv-${id}`, id, `hash-${id}`, chance(0.5) ? `friend${tag}${i}@gmail.com` : null, someone(), now + (chance(0.5) ? DAY : -DAY));
    if (chance(0.1)) sql.exec("INSERT INTO added (workspace, email, role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)", id, `cto${tag}${i}@acme.cn`, someone(), ago(10));
  }
  for (let i = 0; i < spec.codes; i++) {
    const code = `C${tag}${String(i).padStart(3, "0")}${pick(["A", "B"])}-SCAL-E${String(i % 1000).padStart(3, "0")}`;
    const used = chance(0.4);
    sql.exec("INSERT INTO invite_codes (code, note, created_by, created_at, expires_at, revoked_at, used_by, used_at, workspace, beta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      code, chance(0.5) ? `${pick(WORDS)} ${pick(NAMES)}` : "", pick(subs), ago(60), now + Math.floor((r() * 10 - 3) * DAY), chance(0.1) ? ago(5) : null,
      used ? someone() : null, used ? ago(30) : null, used && chance(0.6) ? (chance(0.1) ? "gone-ws" : pick(ws)) : null, chance(0.3) ? 1 : null);
  }
  for (let i = 0; i < spec.pending; i++) {
    sql.exec("INSERT INTO pending (email, beta, may_create, added_by, added_at) VALUES (?, ?, ?, ?, ?)", `pending${tag}${i}@acme.cn`, chance(0.5) ? 1 : 0, chance(0.5) ? 1 : 0, pick(subs), ago(30));
  }
  for (let i = 0; i < spec.feedback; i++) {
    const id = `01SCALEFB${tag}${String(i).padStart(17 - tag.length, "0")}`;
    sql.exec(`INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, logs, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'body', ?, '', NULL, NULL, ?, ?, ?)`,
    id, (tag === "" ? 0 : 100_000 * tag.charCodeAt(0)) + i + 1, `k${tag}${i}`, pick(["beta", "stable"]), pick(subs), pick(subs), `report ${i}`, pick(["station", "web", "android"]), pick(["new", "new", "triaged", "fixed", "wontfix"]), ago(30), ago(10));
    for (let n = Math.floor(r() * 4); n > 0; n--) {
      sql.exec("INSERT INTO feedback_replies (id, feedback, author, by, text, created_at, delivered_at) VALUES (?, ?, ?, '', 'reply', ?, NULL)", `${id}-r${n}`, id, pick(["team", "reporter"]), chance(0.3) ? now - DAY : ago(10));
    }
  }
  // (counted referrals raise a free plan's caps: some creators have them)
  for (let i = 0; i + 1 < subs.length && i < spec.users / 10; i += 2) {
    sql.exec("INSERT OR IGNORE INTO referrals (invitee_sub, inviter_sub, code, claimed_at, activated_at, activated_station) VALUES (?, ?, 'ref', ?, ?, NULL)", subs[i + 1], subs[i], now - DAY, now - DAY);
  }
}
