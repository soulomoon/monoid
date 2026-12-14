// The real-size corpus the Pion core is held to (`pion/client-core/test/real-size/`, replayed by
// `test/parity-real-size.test.mjs` through `test/real-size-replay.mjs`), made of the TypeScript core's real-size rig
// (`client/core-ts/test/real-size-asked.ts` `held`, `ASKED`, `CAUSES`; `real-size.ts` its workspace):
//
// - each run's account database as the TypeScript core left it (`<run>.sqlite.br`),
// - what its stations and the cloud say, raw, as the Pion core is told it through `parity_cli` (HTTP answers, event
//   stream events, host readings, the app's calls: `steps`),
// - what the TypeScript core sends each way the app asks a topic (`first`), what each cause sends each of them and what
//   it holds after (`causes`), and what a topic kept and asked again holds (`kept`).
//
// Where the rig gives the views something otherwise than a core's own code would, the core's own code is run on the
// same input first (`complete`), and the values sent are asked again after it: a topic is held to what the core makes
// of what its stations said, never to what the rig set. No value is masked or left out.
//
//   cd client/core-ts && node --import ./test/setup-env.mjs ../../pion/client-core/scripts/real-size-corpus.mjs [--write | --check | --to <dir>]
//
// Without either it replays the corpus it made on the Pion core (`PION_PARITY_BIN`, else built) and says each value
// that differs (`REAL_SIZE_OUT=<dir>`: both sides of each written there). `--write` writes the corpus; `--check` fails
// if what it makes differs from what is checked in; `--to <dir>` writes it there, at the size of the worker thread it
// runs in (the scale gate's). Runs where `client/core-ts` has its packages installed.
import { createHash } from "node:crypto";
import { brotliCompressSync, constants } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
// (every name of the TypeScript core and its rig, through one file its typecheck reads: real-size-corpus-names.ts)
import {
  currentLang, holdLanguage, applyKeyed, MOVE_PAGE, MOVE_SHOWN_MOST, moveLimit, Attend, askAnswers, keepOs, fetchProjectsInfo,
  NET_EVERY_MS, StationTopics, Runner, FakeHost, TestTime, OwnHeld, marksOf, mineFor, rowShared, rowWords, rowsMemo, rowsShared,
  sharedPlace, sidecarOf, digest, threadAfter, LAST_SEEN, chatPeekKey, topicKey, workloadWindow,
  ASKED, CAUSES, LONG, WINDOWS, WINDOW_GROUPS, WINDOW_STEP, held, topicOf,
  CHANGELOG_DEVICE, CHANGELOG_SEEN, CHAT, CHAT_MESSAGES, JOB, JOB_LOG_LINES, LETTERS_COUNT, MOVES_ASKED, OUTLINED, PEOPLE, STATIONS, UP,
  changelogFeed, chatPage, devicesSaid, fixture, jobLogOf, jobsMoved, lettersHeld, thingsHeld, liveStepped, messageAdded, more, othersPresetsOf,
  outlinedEdit, outlinedRevision, outlinedSaid, outlinedWorking, records, screensMoved, screensOf, sessionMade, thingSaid, usageRead, workloadOf, cardCame,
  chatArchived, chatRenamed, DRIVE, driveAdded, SEARCH, subchatSearchOf,
  devicesAdded, hostReading, memberJoined, overviewMoved, quotaChanged, telegramMoved, netOf, resourcesOf,
  boardDraftsChanged, changelogReleased, othersPresetsChanged, presetRecordsChanged, presetsChanged,
} from "../../../client/core-ts/test/real-size-corpus-names.ts";
import { buildPion } from "../test/parity-b6d2-budgets-support.mjs";
import { CORPUS_VERSION, REAL_SIZE_DIR, SECURE_FIELDS_OF, SECURE_NAMES, attachmentChange, differences, replayed, packed, steady, unpacked } from "../test/real-size-replay.mjs";

// (the client core's own `effect`, the one its sources run on: `Attend.load`)
const { Effect } = await import(new URL("../../../client/core-ts/node_modules/effect/dist/index.js", import.meta.url).href);
const q = encodeURIComponent;
const RUNS = { "first-page": false, "six-pages": true };
/// The topics the app keeps as it lets go of them, asked again after each of `KEPT_CAUSES` (topic-bytes.test.ts `KEPT`).
const KEPT = new Set(["workspace", "stations", "stationNet", "profiles", "connects", "usage", "archive", "chat"]);
const KEPT_CAUSES = new Set(["host", "quota", "message", "minute"]);
/// Fields of a value the Pion core says that the TypeScript rig's value has not, each with why: held apart, asserted by
/// the replay on its own, every other field equal. None now: the rig gives the views the person's Git commit identity
/// (`gitIdentityOf`, of what `real-size.ts` `records` keeps), and the stations answer what it keeps (`GIT_IDENTITY`).
const APART = {};
/// What a station answers GET /git-identities of the person (`me`) and the workspace's members.
/// (the identity `real-size.ts` `records` keeps as confirmed, `gitIdentityPrefs`: taken by the stations up, so each says
/// the same of it)
const GIT_IDENTITY = (base, email) => {
  const me = { email, gitName: PEOPLE[0].name, gitEmail: PEOPLE[0].email, updatedAt: base - 86_400_000 };
  return { workspace: "ws", members: [me], me };
};
// (the chat's station's stream resumed from where the device heard it last, `steps`; and how long its connection's card
// was shown before the pages were asked, its figures read by the core's own sampler meanwhile)
const HEARD = "a1.300";
const NET_MS = 60000;

// ── the chat's thread, as its station keeps it ──

/// The chat's thread whole as its station keeps it (`real-size.ts` `chatPage` of all of it): what each read of its entries
/// is answered with, in both runs.
const chatThread = (h) => chatPage(h.base, CHAT_MESSAGES);

/// The chat's thread's summary as its station says it, one object for both cores (TS `putThread` in `complete`, the
/// Pion core's `/threads` and `/threads/1001` answers in `steps`): the threads list's (`real-size.ts:691`), its `last`
/// as far as its entries go and read to its end, so it opens on its latest page (`topics.ts` `#opening`) as the rig's
/// page is. (Its chat row says `unread` as its station says it, `real-size.ts:644` `i % 6 === 0`: a row's unread is the
/// viewer's mark, kept apart from the thread's read, and the two may disagree, as here.)
function chatSummary(h) {
  const listed = fixtureOf(h).find(([topic]) => topic.topic === "threads" && topic.station === CHAT.station)[1];
  const was = listed.find((t) => t.id === CHAT.thread);
  const last = chatThread(h).last;
  return { ...was, last, read: last, unread: 0 };
}

/// The chat's page as `station/topics.ts` `StationTopics` makes it of what the device holds of its thread (its summary,
/// its entries: `complete`), in the rig's `thread` topic's place (the rig sets a page itself: `real-size.ts:1022`
/// `chatPage`): its window opened where `#opening` opens it, and in the six-pages run gone back five pages with `older()`
/// as `chat.older` asks it, each a page before its window, at most `WINDOW` of its messages kept. Its station is not
/// asked: all of the thread is held (its link holds nothing more; a read of what is held asks nothing).
const chatTopics = new WeakMap();
async function chatPageShown(h, back = 0) {
  const topic = { topic: "thread", station: CHAT.station, thread: CHAT.thread };
  let topics = chatTopics.get(h);
  if (topics === undefined) {
    const link = { memory: new Map(), errors: new Map(), state: { state: "online" }, catching: null };
    const asked = (_station, _key, effect) => effect;
    const channels = { older: () => Effect.void, range: () => Effect.void, bring: () => {}, behind: () => false, latestMissing: () => false, catchUp: () => {} };
    const sync = { link: () => link, reachable: () => true, seen: { read: () => {} }, ask: asked, channels };
    topics = new StationTopics({ views: h.t.views, data: h.t.data, store: h.t.store, runner: h.t.store.runner, host: h.t.host }, sync);
    chatTopics.set(h, topics);
  }
  // (opened first, its window made; then gone back from it)
  let value = topics.compute(topic);
  for (let i = 0; i < back; i++) {
    await h.t.store.runner.run(topics.older(CHAT.station, CHAT.thread));
    value = topics.compute(topic);
  }
  if (!value || !("ok" in value)) throw new Error(`the chat's page: ${JSON.stringify(value)}`);
  h.t.set(topic, value.ok);
}

/// The chat's own row as its station answers the card that peeks at it (`sync.ts` `chatPeekShown`: `GET /chats?archived=1&
/// session=<key>`, its rows those of that chat: the one the station lists of it, `real-size.ts` `rowOf`).
const peekRow = (h) => fixtureOf(h).find(([topic]) => topic.topic === "chatRows" && topic.station === CHAT.station)[1].find((r) => r.session === CHAT.keys[0]);

/// The chat peeked at as `station/topics.ts` `StationTopics` makes it (`chatPeek`: what its station answered as the card
/// showed, `sync.ts` `chatPeekShown`'s `{ row, archived }` in its link's memory), in the rig's `chatPeek` topic's place
/// (the rig sets a value already shaped, `real-size.ts:2002-2033`, made by no core of any station's answer).
function chatPeekShown(h) {
  const topic = { topic: "chatPeek", station: CHAT.station, session: CHAT.keys[0] };
  const row = peekRow(h);
  const link = { memory: new Map([[chatPeekKey(CHAT.keys[0]), { row, archived: Boolean(row.archived) }]]), errors: new Map(), state: { state: "online" } };
  const sync = { link: () => link, reachable: () => true, seen: { read: () => {} } };
  const value = new StationTopics({ views: h.t.views, data: h.t.data, store: h.t.store, runner: h.t.store.runner, host: h.t.host }, sync).compute(topic);
  if (!value || !("ok" in value)) throw new Error(`chatPeek: ${JSON.stringify(value)}`);
  h.t.set(topic, value.ok);
}

/// The station gone in `down`, and what its transport says as its stream ends (parity_cli `BUDGET_UNREACHABLE`).
const DOWN_STATION = "ws/willow";
const DOWN_SAID = "unreachable";

/// How long the clock runs on past a cause where the rig's own (1000 ms) is too short for what its station said to be
/// taken up, the same for both cores: a station's `thread` event asks the searches of it shown again
/// `SEARCH_STALE_MS` (2000) after (`station/sync.ts:261`, `#searchStale` `:1687`), each once its words settled,
/// `SEARCH_SETTLE_MS` (150) more (`:258`, `searchShown` `:1641`).
// Drain the in-place correction at the same instant, before the next minute refreshes unrelated pages.
const MS = { subchat: 2200, attachmentRevision: 0 };

/// Causes the rig runs otherwise than a core would, each with why, run so instead.
const RUN = {
  // Replay both edits in the same station overview so the later clock samples keep their original times.
  off: (h) => {
    CAUSES.off.run(h);
    CAUSES.modelToggle.run(h);
  },
  // (the rig sets each `stationMove` topic to `moveOf`'s value, already shaped, real-size-asked.ts:622; as the sync takes
  // its `move` event, the pages read again where shown, `movesShown` makes what each then says)
  moving: (h) => movesShown(h, 1),
  // (a sample more: Maple's machine as its `/resources` stream tells it, the rig's own value (a `resources` event is what
  // GET /resources answers, station/src/api/routes/usage.ts `followed`, kept as `sync.ts` `resourcesWatch` keeps it);
  // and the device's connection to it one reading on, as the mesh gives it from the next sample (`netMore`), taken by
  // `netSampled`'s sampler then, not the rig's `netOf(…, 1)` set whole)
  sample: (h) => {
    h.t.set({ topic: "stationResources", station: CHAT.station }, resourcesOf(h.base, 0, 1));
    h.net.readings.push(netMore(h));
  },
  // (Willow's stream, open since the minute, ended by the station gone: its link as `station/link.ts`'s end of a stream
  // that stood makes it (:1222-1225, `reconnecting` with the end's words: the stream's failure, :1132-1135, what its
  // transport said, `DOWN_SAID`), not the offline the rig sets (`real-size-asked.ts:576`); its rates as `topics.ts`
  // makes them of that link (`ratesOpened`))
  down: (h) => {
    const link = { state: "reconnecting", message: DOWN_SAID };
    h.t.set({ topic: "link", station: DOWN_STATION }, link);
    ratesOpened(h, [DOWN_STATION], link);
  },
  // (`UNTOLD.archived`: the rig sets the archived rows whole where a page shows them, which the sync never reads again
  // for a station's archiving, real-size-asked.ts `CAUSES.archived`; told as the station tells it, the row gone alone)
  archived: (h) => sharedTold(h, CHAT.station, chatArchived(h.base, h.t.host.nowMs()).rows),
  // (a chat of the viewer's came to wait on a card, its row told as its station makes it (`sharedTold`), and the notice
  // its row makes, its rows as held before and after told the rig's `notices` as core.ts's attention tells them of the
  // rows' change, `attention.ts:47` `data.onChats` (the rig's own cause tells them the fixture's, not as held))
  card: (h) => {
    const { rows, after } = cardCame(h.base, h.t.host.nowMs());
    const before = h.t.data.chat(CHAT.station, after.id);
    sharedTold(h, CHAT.station, rows);
    h.notices.changed(CHAT.station, [{ id: after.id, before, after: h.t.data.chat(CHAT.station, after.id) }], false);
  },
  // (a chat named by its agent: its row told again, as its station makes it)
  renamed: (h) => sharedTold(h, CHAT.station, chatRenamed(h.base)),
  // (a station's `projects` event as the TS core takes it: `views/projects.ts:820-824` enqueues `fetchProjectsInfo` of
  // the station that told it, :784; of a station whose overview names no `projects` among its features, as none of
  // real-size.ts's does (`real-size.ts:568`), it asks nothing and keeps only what `persistWorkspaceInfo` keeps,
  // :701-705, :791-794. The rig's own cause puts the workspace's info whole (`real-size-asked.ts` `CAUSES.projectInfo`),
  // which no core makes of a station that keeps no projects)
  projectInfo: (h) => projectsResumed(h),
  // (the chat's agent writing on, as the TS sync takes its station's `thread` event (`sync.ts:2866-2904`): the entry into
  // its log, its summary made of the one held (`thread-after.ts` `threadAfter`, the station leaving it to the device)
  // and its row as the station's `chat-shared` says it (`sharedTold`); the page then shown. The rig's own cause puts
  // `messageAdded`'s summary as it is (`real-size.ts:1195` `{...t0, last: n, read: n}`, keeping t0's `unread`), which no
  // core makes of the event)
  message: (h) => agentSaid(h, messageAdded(h.base, h.t.host.nowMs(), h.chat)),
  // (the chat's agent's message, its picture and pull request, so too; and the chat's whole log, where its things are
  // found, as the rig's own cause sets it: views.ts `#thingsMade`)
  // (the rig sets the chat's letters whole, `lettersHeld(base, LETTERS_COUNT + 1)` (real-size-asked.ts:548), a value
  // already shaped that drops what came into the chat's log since (`thing`'s message); the TS sync takes the `letters`
  // event into their own log alone (`station/sync.ts:2911-2923`): the letter more, all else held as it was)
  letter: (h) => {
    const topic = { topic: "letters", station: CHAT.station, thread: CHAT.thread, legacy: true };
    const now = lettersHeld(h.base, LETTERS_COUNT + 1);
    const was = h.t.store.get(topic);
    h.t.set(topic, was === undefined ? now : { ...was, letters: now.letters, thread: { ...was.thread, lettersLast: now.thread.lettersLast } });
  },
  thing: async (h) => {
    const said = messageAdded(h.base, h.t.host.nowMs(), h.chat, thingSaid(h.t.host.nowMs()));
    await agentSaid(h, said);
    h.t.set({ topic: "letters", station: CHAT.station, thread: CHAT.thread, legacy: true }, lettersHeld(h.base, undefined, [said[0][1].entries.at(-1)]));
    h.t.set({ topic: "letters", station: CHAT.station, thread: CHAT.thread, things: true }, thingsHeld(h.base, [said[0][1].entries.at(-1)]));
  },
};

/// The chat's agent's message (`said`, `messageAdded`'s) as the TS sync takes its station's `thread` event and the row
/// its list then makes (`chat-shared`), the chat's page then shown.
async function agentSaid(h, said) {
  const page = said.find(([topic]) => topic.topic === "thread")[1];
  const rows = said.find(([topic]) => topic.topic === "chatRows")[1];
  const entry = page.entries[page.entries.length - 1];
  const before = h.t.data.thread(CHAT.station, CHAT.thread);
  h.t.data.putItems("entry", CHAT.station, String(CHAT.thread), [[entry.n, entry]]);
  const next = threadAfter(before, [entry], h.t.views.me("ws").email);
  if (next !== null && next !== before) h.t.data.putThread(CHAT.station, next);
  sharedTold(h, CHAT.station, rows);
  await chatPageShown(h);
}

// ── the station's chat list as it makes it for everyone, and the viewer's marks ──

/// What of a row as the fixture's station lists it whole (`real-size.ts` `rowOf`, its `GET /chats`) is the viewer's own,
/// which `chat-row.ts` `rowFor` puts in of their marks: not in the row the station makes for everyone.
const VIEWER_FIELDS = new Set(["unread", "mine", "pinned", "hidden", "muted", "answered"]);

/// A row as its station makes it for everyone (`GET /chats?shared=1`, `chat-shared`: `pion/station` `readops_chats`
/// `shared.pion`) of the viewer `me` (a person, as a row names one), whose row the listed one is: the listed row without
/// the viewer's own, with what its latest message says of who said it (`said`, `chatparts.pion` `said_of`: its number
/// and author, and where a person wrote it the latest before it they did not), and whose it is (`mineOf`) naming the
/// viewer where it is theirs (`mine`) and not where not, so that `rowFor` makes the listed row's `mine` of it.
function sharedOf(row, me) {
  const shared = Object.fromEntries(Object.entries(row).filter(([k]) => !VIEWER_FIELDS.has(k)));
  const last = row.last;
  shared.said = last ? { n: last.seq, authorKind: last.authorKind, author: last.author, other: last.authorKind === "person" ? last.seq - 1 : null } : null;
  const isMe = mineFor(me.email, []);
  const whose = Array.isArray(row.mineOf) ? row.mineOf : [];
  shared.mineOf = row.mine === true ? (whose.some(isMe) ? whose : [me, ...whose]) : whose.filter((p) => !isMe(p));
  return shared;
}

/// The fixture's rows of a rig, made once (real-size.ts `fixture` makes every station's afresh each call: asked once a
/// row of each station's list, it was most of the corpus's time at three times the stations).
const FIXTURES = new WeakMap();
function fixtureOf(h) {
  let rows = FIXTURES.get(h);
  if (rows === undefined) FIXTURES.set(h, (rows = fixture(h.base, h.chat)));
  return rows;
}

/// The viewer as the fixture's rows name them (a person of theirs whose email is the account's).
function viewerOf(h) {
  const email = h.t.views.me("ws").email;
  const isMe = mineFor(email, []);
  for (const row of listedOf(h, CHAT.station)) for (const p of [row.creator, ...(row.people ?? [])]) if (isMe(p)) return p;
  return { id: email.toLowerCase(), name: email, email: email.toLowerCase(), via: "cloud" };
}

/// The rows a station lists in the fixture (`chatRows`).
const listedOf = (h, station) => fixtureOf(h).find(([topic]) => topic.topic === "chatRows" && topic.station === station)[1];

/// The viewer's marks as the station keeps them (`GET /chats?marks=1&own=1`, `rows-made.ts` `Marks`): where they read
/// each chat to as its threads list says it (`/threads`' `read`; the chat's thread's `chatSummary`), else as the listed
/// row says (to its latest where it is not unread, one before where it is), and the rows they pinned. Nothing kept from
/// archiving, hidden, muted or let go of; no Slack identity of theirs.
function marksSaid(h, station) {
  const reads = {};
  for (const row of listedOf(h, station)) {
    if (typeof row.thread === "number" && row.last) reads[row.thread] = row.unread ? row.last.seq - 1 : row.last.seq;
  }
  const threads = fixtureOf(h).find(([topic]) => topic.topic === "threads" && topic.station === station)?.[1] ?? [];
  for (const t of threads) if (typeof t.read === "number") reads[t.id] = t.read;
  if (station === CHAT.station) reads[CHAT.thread] = chatSummary(h).read;
  const pins = {};
  for (const row of listedOf(h, station)) if (typeof row.pinned === "number") pins[row.id] = row.pinned;
  return { kept: [], hidden: [], muted: [], pins, selves: [], dismissed: [], reads };
}

/// What the TS sync holds of each up station's list (`link.sharedRows`, `link.own`, `link.rows`), by the rig's database.
const SHARED = new WeakMap();

/// Each up station's chat list and the viewer's marks read as `station/sync.ts` reads them on a link restored
/// (`:703-711`: `#marksWhole`, `#sharedWhole`), the rows then made whole (`#made`, :3714-3722: `rowsShared`, written by
/// `Data.setSharedChats` with their sidecars and what they were made for).
function sharedRead(h) {
  const me = h.t.views.me("ws").email;
  const viewer = viewerOf(h);
  const words = rowWords();
  const held = new Map();
  for (const station of UP) {
    const shared = new Map(listedOf(h, station).map((row) => [String(row.id), sharedOf(row, viewer)]));
    const own = new OwnHeld(marksOf(marksSaid(h, station)), me);
    const memo = rowsMemo();
    const list = rowsShared(shared.values(), own, me, words, memo);
    const sidecars = new Map([...shared].map(([id, row]) => [id, sidecarOf(row, digest(row))]));
    const meta = { me, selves: [...own.selves], lang: currentLang(), hiddenKnown: own.hidden !== undefined, mutedKnown: own.muted !== undefined, noRouteBuild: null };
    h.t.data.setSharedChats(station, list, list.map(sharedPlace), sidecars, own, meta);
    held.set(station, { shared, own, memo, words, viewer });
  }
  SHARED.set(h.t.data, held);
}

/// A station's list as a cause makes it (`rows`, the fixture's station's list whole with the cause's own change: what
/// differs from its list as the fixture lists it, the rest as earlier causes left it) told by key as the TS sync takes
/// its events (`station/sync.ts` `chat-shared` :3157-3173, a row the same as held told nothing; `chat-shared-removed`):
/// each row changed made of the marks held (`#made`, :3739-3765: `rowShared`, `Data.putSharedBatch` at its
/// `sharedPlace`), each no longer listed dropped.
function sharedTold(h, station, rows) {
  const held = SHARED.get(h.t.data).get(station);
  const base = new Map(listedOf(h, station).map((row) => [String(row.id), JSON.stringify(sharedOf(row, held.viewer))]));
  const updates = [];
  const said = [];
  const drops = [];
  const now = new Set();
  for (const row of rows) {
    const id = String(row.id);
    const shared = sharedOf(row, held.viewer);
    now.add(id);
    if (base.get(id) === JSON.stringify(shared)) continue;
    const prev = held.shared.get(id);
    if (prev !== undefined && digest(prev) === digest(shared)) continue;
    held.shared.set(id, shared);
    said.push(shared);
    const made = rowShared(shared, held.own, held.words, held.memo);
    updates.push({ row: made, place: sharedPlace(made), sidecar: sidecarOf(shared, digest(shared)) });
  }
  for (const id of base.keys()) {
    if (now.has(id) || !held.shared.has(id)) continue;
    held.shared.delete(id);
    held.memo.rows.delete(id);
    drops.push(id);
  }
  if (updates.length > 0 || drops.length > 0) h.t.data.putSharedBatch(station, updates, drops, [], null);
  // (what the station told, for the Pion core: `rowsTold`)
  SAID_SHARED.set(h, { station, rows: said, gone: drops });
}

/// What the station told of its list as the TS sync took it last (`sharedTold`), by rig: its rows and those it no longer
/// lists.
const SAID_SHARED = new WeakMap();

// ── what the TypeScript core sends ──

/// The rig's core parts (`held`'s `inner`) by its database, for what `complete` runs on them.
const INNERS = new WeakMap();

/// What core.ts gives the views that the rig does not (`held`'s `on.env`), each the core's own code on the rig's state.
const ENV = ({ data, inner }) => (INNERS.set(data, inner), {
  // (what this device can answer of an agent's vault request, `views.ts` `vaultAnswers` as core.ts gives it)
  vaultAnswers: (ws, asks) => askAnswers(inner, ws, asks),
  // (a station's last direct contact, as `station/sync.ts` `lastSeen` reads it where no link of it is held: what the
  // device kept of it)
  lastSeen: (station) => {
    const at = data.stationMemory(station, LAST_SEEN);
    return typeof at === "number" ? at : null;
  },
});

/// What core.ts's router does with a value once made that the rig's does not (`held`'s `on.after`): a chat as its UIs
/// attend to it, its unread line put in (`core.ts:555` `inner.router.after = attention.attended`), as `attention.ts`
/// `attended` says it with `attend.ts` `Attend.chat`. Not through an `Attention` of its own: one made beside the rig's
/// takes the rows' notices as they change (`attention.ts:36-50`, a second `Notices` on `data.onChats`), which are the
/// rig's own `notices`' (`real-size-asked.ts` `pageOwners`, standing in for the core's), and the `notices` topic said
/// none. Nothing here moved (`chatNow`), no read is sent from here (`readPosition`), no stream catches up
/// (`catchUpState`) and nothing is due to read (the rig's chats not focused).
const AFTER = ({ host, data }) => {
  const attend = Effect.runSync(Attend.load(host));
  return (topic, value) => {
    if (topic.topic !== "chat" || value === undefined || !("ok" in value)) return value;
    const id = value.ok?.thread?.id;
    if (typeof id === "number" && data.chatNow(String(topic.station), { thread: id }) !== null) return value;
    return { ok: attend.chat(String(topic.station), typeof topic.session === "string" ? topic.session : null, value.ok, undefined).value };
  };
};

/// What a core's own code does with what the rig gives otherwise (each the code, on the rig's own input), before the
/// values are asked again.
async function complete(h) {
  // (each up station's chat list and the viewer's marks, as the sync reads them as its link opens)
  sharedRead(h);
  // (the chat's thread as the sync keeps what its station said of it: its summary, `Data.putThread` as `#threadSummary`
  // does, and its entries in their log, as `channels.ts` keeps what it read: `real-size.ts` sets only the page)
  const page = chatThread(h);
  h.t.data.putThread(CHAT.station, chatSummary(h));
  h.t.data.putItems("entry", CHAT.station, String(CHAT.thread), page.entries.map((e) => [e.n, e]));
  await chatPageShown(h, h.chat === CHAT_MESSAGES ? 5 : 0);
  chatPeekShown(h);
  for (const [topic, body] of [...fixtureOf(h), ...more(h.base)]) {
    // (a station's host reading as `station/sync.ts` takes its `host` event: the system it runs on kept, station-os.ts)
    if (topic.topic === "host") {
      const at = topic.station.lastIndexOf("/");
      keepOs(h.t.data, topic.station.slice(0, at), topic.station.slice(at + 1), body?.os);
    }
  }
  await projectsResumed(h);
  await netSampled(h);
  ratesOpened(h);
  movesShown(h, 0);
}

/// What each up station but the chat's tells of its sessions' rates as `station/topics.ts` makes it (`stationRates`,
/// :450-452) of its link once its stream opened over the minute (`steps`): up, and its stream saying nothing of rates
/// (`sync.ts` `ratesOpened`, :391-396: no `stillfail-live-rates`, which only the chat's station's says,
/// station/src/api/events.ts:1372), so none told. The chat's station's are the rig's (`ratesOf`), as its stream told
/// them. `state`: its link's, as it stands then.
function ratesOpened(h, stations = UP.filter((s) => s !== CHAT.station), state = { state: "online" }) {
  for (const station of stations) {
    const link = { state, ratesSupported: false, rates: new Map(), errors: new Map() };
    const sync = { link: (address) => (address === station ? link : undefined), wire: {}, seen: { read: () => {} } };
    const topic = { topic: "stationRates", station };
    const value = new StationTopics({ host: h.t.host, data: h.t.data, store: h.t.store }, sync).compute(topic);
    if (!value || !("ok" in value)) throw new Error(`stationRates ${station}: ${JSON.stringify(value)}`);
    h.t.set(topic, value.ok);
  }
}

/// What the projects' part does as the chat's station's stream comes back resumed (`station/sync.ts:698-701` asks each
/// part's `resumed`; `views/projects.ts:826-833` asks `fetchProjectsInfo`, :784): its overview naming no `projects`
/// among its features, it asks nothing (:791-794) and keeps only what `persistWorkspaceInfo` keeps (:654-679), the info
/// kept from before by no station let go of once no station of the workspace may still say it. The station is reached as
/// a stream open reaches it (`reached`, :692-693: the rig's links are said, none reachable), nothing else changed.
async function projectsResumed(h) {
  const inner = INNERS.get(h.t.data);
  const reaching = { ...inner, stations: { ...inner.stations, reachable: (address) => address === CHAT.station } };
  await inner.runner.run(fetchProjectsInfo(reaching, CHAT.station));
}

/// The chat's station's connection as `station/topics.ts` `#sampleNet` makes it of the mesh's readings over the minute
/// its card was shown (`timedReadings`, what the Pion core is told), in the place of the fixture's `net` (`netOf`, whose
/// figures no reading gives: its round trip is not its last sample's). Run by `StationTopics` itself on a link that holds
/// what a link holds (`addr`, `memory`, `errors`) and a wire that gives the reading of the moment, on a test clock of
/// the rig's kind over the same minute as the Pion core's (the rig's own is past it): started as the card shows it
/// (`start`, :239), sampled every `NET_EVERY_MS` (:1378), read as the topic is made (`compute`, :440-443). The card
/// stays shown (the pages ask `stationNet`), so it samples on as the rig's clock passes, its clock brought up to the
/// rig's at each sample and what it made shown then; the readings it reads (`h.net.readings`) are what the Pion core
/// is told, a cause's own added at their time.
async function netSampled(h) {
  const station = CHAT.station;
  const sampled = [...fixtureOf(h), ...more(h.base)].find(([topic]) => topic.topic === "net" && topic.station === station)[1];
  const from = h.base + 1 - NET_MS;
  const readings = timedReadings(sampled, meshNet(sampled), from);
  const host = new FakeHost(new TestTime(from));
  const runner = new Runner(host.time.clock);
  const link = { addr: station, memory: new Map(), errors: new Map() };
  const wire = { net: () => readings.findLast((r) => r.at <= host.nowMs())?.reading ?? null };
  const sync = { link: (address) => (address === station ? link : undefined), wire, seen: { read: () => {} }, openEvents: () => {} };
  const core = { host, runner, data: h.t.data, store: { authGen: h.t.store.authGen, invalidate: () => {} }, scheduler: { prioritize: () => {} }, meshNow: () => null };
  const topics = new StationTopics(core, sync);
  const topic = { topic: "net", station };
  topics.start(topic);
  await host.time.pass(NET_MS, 100);
  let shown;
  const show = () => {
    const value = topics.compute(topic);
    if (!value || !("ok" in value)) throw new Error(`net ${station}: ${JSON.stringify(value)}`);
    if (value.ok !== shown) h.t.set(topic, (shown = value.ok));
  };
  show();
  // (the rig's clock passing: the sampler's brought up to it at the first of the pass's own steps at or after each
  // sample, what it made shown there, the pass's steps where they were)
  const time = h.t.host.time;
  const pass = time.pass.bind(time);
  const along = async () => {
    const lag = h.t.host.nowMs() - host.nowMs();
    if (lag > 0) await host.time.pass(lag, 100);
    show();
  };
  time.pass = async (ms, step = 10) => {
    await along();
    const start = h.t.host.nowMs();
    const end = start + ms;
    while (h.t.host.nowMs() < end) {
      const sample = from + (Math.floor((host.nowMs() - from) / NET_EVERY_MS) + 1) * NET_EVERY_MS;
      const at = Math.min(end, start + Math.ceil((sample - start) / step) * step);
      await pass(at - h.t.host.nowMs(), step);
      await along();
    }
  };
  h.net = { readings, from };
}

/// The reading of the device's connection to the chat's station that `sample` brings: the last one two seconds on by the
/// fixture's next sample (`netOf(…, 1)`'s last: its round trip, its rates for two seconds, its packets), from the
/// sampler's next sample on.
function netMore(h) {
  const last = h.net.readings.at(-1);
  const s = netOf(h.base, 1).samples.at(-1);
  const at = Math.max(last.at + 1, h.net.from + (Math.floor((h.t.host.nowMs() - h.net.from) / NET_EVERY_MS) + 1) * NET_EVERY_MS);
  const r = last.reading;
  const reading = {
    ...r, rttMs: s.rttMs, rxBytes: r.rxBytes + 2 * s.rxBps, txBytes: r.txBytes + 2 * s.txBps,
    today: [r.today[0] + 2 * s.rxBps, r.today[1] + 2 * s.txBps], packets: { ...r.packets, sent: r.packets.sent + s.sent, lost: r.packets.lost + s.lost },
  };
  return { at, reading };
}

/// The link's reading as the mesh gives it (`mesh.ts` `net`), of what the fixture's sampled `net` was read from at its
/// last sample.
function meshNet(sampled) {
  return {
    path: sampled.path, relay: sampled.relay, rttMs: sampled.rttMs, rxBytes: sampled.rxBytes, txBytes: sampled.txBytes,
    packets: { path: sampled.path, sent: sampled.samples.reduce((n, s) => n + s.sent, 0), lost: sampled.samples.reduce((n, s) => n + s.lost, 0) },
    measured: sampled.measured && { measuring: sampled.measured.measuring, relays: sampled.measured.relays.map((r) => [r.relay, r.rttMs]), moved: sampled.measured.moved },
    today: [sampled.todayRxBytes, sampled.todayTxBytes], lan: sampled.lan,
  };
}

/// What moving Maple's things stands at as each way the app asks it shows it (`moveOf`'s, `step` chats on): what its
/// GET /move pages say (`moveReplies`), held as `station/sync.ts` `#move` holds them, made the page's by
/// `station/topics.ts` `stationMove` (`#moveShown`: the workspace's other stations as the rig has them, their room as
/// their overviews say it), in the rig's `stationMove` topics' place (the rig shapes them itself: `moveOf`).
function movesShown(h, step) {
  for (const a of MOVES_ASKED) {
    const topic = { topic: "stationMove", station: CHAT.station, ...a };
    const pages = moveReplies(topic, h.base, step);
    // (`#move`'s `held`: the first page, the asked module's items of all its pages and where its list goes on from)
    let held = pages[0][1];
    if (a.module !== "") {
      const items = pages.flatMap(([, raw]) => raw.modules.find((m) => m.id === a.module).items);
      const after = pages.at(-1)[1].modules.find((m) => m.id === a.module).more;
      held = { ...held, modules: held.modules.map((m) => (m.id === a.module ? { ...m, items: items.slice(0, moveLimit(a.limit)), more: after } : m)) };
    }
    // (the station's link as `sync.ts` `#move` leaves it: in its memory what GET /move answered, under the topic's key,
    // no error, online; and a sync that hands it over, `StationTopics`' `sync.link`)
    const link = { memory: new Map([[topicKey(topic), held]]), errors: new Map(), state: { state: "online" } };
    const sync = { link: () => link, seen: { read: () => {} } };
    const value = new StationTopics({ views: h.t.views, data: h.t.data, store: h.t.store }, sync).compute(topic);
    if (!value || !("ok" in value)) throw new Error(`stationMove ${JSON.stringify(a)}: ${JSON.stringify(value)}`);
    h.t.set(topic, value.ok);
  }
}
/// The messages to `ids` once `f` was done and the clock passed `ms`, by id.
async function sent(h, f, ms = 100) {
  h.t.host.takeEmitted();
  f();
  await h.t.host.time.pass(ms, 100);
  const out = new Map();
  for (const [, m] of h.t.host.takeEmitted()) out.set(m.id, [...(out.get(m.id) ?? []), m]);
  return out;
}

/// The rows each up station's notices were told of, by rig (`rig`).
const NOTICED = new WeakMap();

/// A rig as `held` makes it, completed, and what each way the app asks its topics is sent as it subscribes then.
async function rig(long) {
  const h = await held(long, { env: ENV, after: AFTER });
  // (the rows the rig's notices were told as it was made, `real-size-asked.ts` `noticesHeard`: before `complete`)
  NOTICED.set(h, new Map(UP.map((station) => [station, h.t.data.shared({ topic: "chatRows", station }) ?? []])));
  // (times in words go out fresh each minute while anything is shown, as core.ts starts the store's minute clock)
  h.t.store.setClock();
  await complete(h);
  for (let i = 0; i < 5; i++) await h.t.host.settle();
  const again = new Map();
  const by = await sent(h, () => h.names.forEach((name, i) => h.t.store.subscribe(1, 2000 + i + 1, topicOf(name), true)));
  h.names.forEach((name, i) => {
    const m = (by.get(2000 + i + 1) ?? []).find((m) => "value" in m || "error" in m);
    if (m !== undefined) again.set(name, m);
  });
  for (let i = 0; i < h.names.length; i++) h.t.store.unsubscribe(1, 2000 + i + 1);
  h.t.host.takeEmitted();
  // (when they were sent: the clock the Pion core's is moved on to before it is asked)
  const at = h.t.host.nowMs() - 100;
  // (each up station last reached as the pages asked it what they show, `link.ts` `#noteContact`: its answers then,
  // kept as a link's memory is kept)
  for (const station of UP) h.t.data.keepStationMemory(station, LAST_SEEN, Math.floor(at / 1000));
  await h.t.host.settle();
  return { h, first: again, at };
}

/// What the account's database holds as the rig left it.
async function seed(h) {
  const accounts = [...h.t.host.sqls].filter(([name]) => name.startsWith("account-"));
  if (accounts.length !== 1) throw new Error(`one account database, not ${accounts.length}`);
  const dir = mkdtempSync(path.join(os.tmpdir(), "real-size-seed-"));
  try {
    const file = path.join(dir, "seed.sqlite");
    await backup(accounts[0][1].db, file);
    const db = new DatabaseSync(file);
    db.exec("VACUUM");
    db.close();
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── what the Pion core is told ──

/// The station answers the fixture's topics are (pion/station's routes, as the TypeScript sync asks them).
function response(topic, body, base) {
  const { url, key, q: words, kind, limit, root, path: at, thread, seq, job, lines } = topic;
  switch (topic.topic) {
    case "linkPreview": return ["/link-preview?url=" + q(url), body];
    case "filePeek": return ["/sessions/" + q(key) + "/peek?path=" + q(at), body];
    case "messagePeek": return ["/threads/" + thread + "/entries?from=" + seq + "&to=" + seq, body];
    case "stationSearch": return ["/search?q=" + q(words) + (kind ? "&kinds=" + q(kind) : "") + "&limit=" + limit, body];
    case "jobLog": return ["/jobs/" + q(job) + "/log?lines=" + lines, body];
    case "drive": return ["/drive/list?root=" + q(root) + "&path=" + q(at), body];
    case "jobs": return ["/jobs?chats=0", body];
    case "archivedRows": return ["/chats?archived=1&page=", { rows: body }];
    case "stationUsage": return ["/usage", body];
    case "stationWorkload": return ["/usage/workload?from=" + topic.from + "&to=" + topic.to + "&stepMs=" + topic.stepMs, body];
    case "presets": return ["/presets", body];
    case "profilePace": return ["/profiles/pace?v=2", body];
    case "stationResources": return ["/resources", body];
    // (GET /threads/:id/letters and …/entries answer `{ last, letters }` and `{ last, entries }`: pion/station
    // readops_views entries.pion; all of the chat's entries as the letters topic holds them, `#letters` asking 1..latest)
    case "letters": {
      const last = Math.max(0, ...body.entries.map((e) => e.n));
      return [
        ["/threads/" + thread + "/letters?from=1&to=" + body.thread.lettersLast, { last: body.thread.lettersLast, letters: body.letters }],
        ["/threads/" + thread + "/entries?from=1&to=" + last, { last, entries: body.entries }],
      ];
    }
    case "session": return ["/sessions/" + q(key) + "?turns=0&jobs=now", body];
    case "stationMove": return moveReplies(topic, base - 1);
    default: return null;
  }
}

// What Maple's GET /move answers (station/src/move/routes.ts moveView), as real-size.ts `moveOf` builds it before it
// shapes it (`raw`, step 0): every page the TS sync asks (`sync.ts #move`), the asked module's from `after`, `limit` each.
const FIXTURE_TITLES = (() => {
  const src = readFileSync(new URL("../../../client/core-ts/test/real-size.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("const TITLES = ["), src.indexOf("] as const;", src.indexOf("const TITLES = [")));
  return [...body.matchAll(/^\s*"(.*)",$/gm)].map((m) => m[1]);
})();
function moveRaw(now, to, module, limit, after, step = 0) {
  const MIN = 60_000;
  const keyOf = (station, i) => `k-${STATIONS[station].id}-${i}`;
  const item = (id, label, state, more = {}) => ({ id, label, state, needs: [], ...more });
  const n = (k, there, label, more = () => ({})) => Array.from({ length: k }, (_, i) => item(`i${i}`, label(i), i < there ? "there" : "here", more(i)));
  const T = (i) => FIXTURE_TITLES[i % FIXTURE_TITLES.length];
  const chats = Array.from({ length: MOVE_SHOWN_MOST + 40 }, (_, i) => {
    const at = 30 + step;
    const label = T(i);
    if (i < at) return item(keyOf(0, i), label, "there");
    if (i === at) return item(keyOf(0, i), label, "moving", { progress: { done: (64 + 40 * step) * 1024 ** 2, total: 412 * 1024 ** 2, unit: "bytes" } });
    if (i < at + 4) return item(keyOf(0, i), label, "stopped", { waitsFor: "accounts i0" });
    if (i < at + 6) return item(keyOf(0, i), label, "failed", { error: `Willow 的磁盘只剩 2.1 GB，这个聊天的文件要 ${3 + i % 4}.4 GB：在 Willow 上腾出空间再试` });
    if (i < at + 8) return item(keyOf(0, i), label, "here", { cannot: "它的工作目录在 station 之外（/Volumes/Work/app）：把目录移进 station 的工作区再迁" });
    return item(keyOf(0, i), label, "here");
  });
  const modules = [
    ["accounts", [], n(6, 3, (i) => `Claude · ${PEOPLE[i % PEOPLE.length].email}`, (i) => (i === 5 ? { cannot: "这台机器自己的登录不迁：在 Willow 上登录它自己的" } : {}))],
    ["chats", ["accounts", "connects", "repos", "vault"], chats],
    ["jobs", ["chats"], n(8, 2, (i) => `dev server · ${T(i)}`)],
    ["connects", ["chats"], n(4, 0, (i) => ["Slack · Acme", "飞书 · 产品群", "Comma · 值班", "Slack · Acme Labs"][i])],
    ["repos", [], n(12, 5, (i) => `github.com/acme/${["app", "station", "web", "infra", "docs", "relay"][i % 6]}${i < 6 ? "" : `-${i}`}`)],
    ["vault", [], n(2, 1, (i) => `${PEOPLE[i].name} 的密钥`)],
    ["settings", [], n(1, 0, () => "归档、自动决策、网络")],
  ];
  return {
    ws: "ws", to,
    modules: modules.map(([id, needs, all]) => {
      const from = id === module && after !== null ? all.findIndex((x) => x.id === after) + 1 : 0;
      const page = all.slice(from, from + limit);
      return { id, needs, done: all.filter((x) => x.state === "there").length, total: all.length, items: page, more: from + limit < all.length ? page.at(-1)?.id ?? null : null };
    }),
    moving: { module: "chats", id: keyOf(0, 30 + step), label: T(30 + step), progress: { done: (64 + 40 * step) * 1024 ** 2, total: 412 * 1024 ** 2, unit: "bytes" } },
    stopped: [1, 2, 3].map((k) => ({ item: `chats ${keyOf(0, 30 + step + k)}`, waitsFor: "accounts i0" })),
    last: { at: now - 5 * MIN, by: PEOPLE[0].email, done: [], refused: [{ item: `chats ${keyOf(0, 40 + step)}`, why: "它要的连接「Slack · Acme」还没迁到 Willow：先迁连接，或用全部迁移" }], stopped: [], resumed: [], failed: null },
  };
}
function moveReplies(topic, now, step = 0) {
  const to = topic.to, module = topic.module, limit = moveLimit(topic.limit);
  if (module === "" && to === "") {
    // (its station's page, nothing of it moved: nothing moving, stopped, failed or there, no last turn)
    const raw = moveRaw(now, "willow", "", MOVE_PAGE, null, step);
    const quiet = { ...raw, to: "", moving: null, stopped: [], last: null,
      modules: raw.modules.map((m) => ({ ...m, done: 0, items: m.items.map(({ id, label, needs }) => ({ id, label, state: "here", needs })) })) };
    return [["/move?to=", quiet]];
  }
  if (module === "") return [["/move?to=" + q(to), moveRaw(now, to, "", MOVE_PAGE, null, step)]];
  const out = [];
  let after = null, got = 0;
  for (;;) {
    const page = Math.min(MOVE_PAGE, limit - got);
    const raw = moveRaw(now, to, module, page, after, step);
    out.push(["/move?to=" + q(to) + "&module=" + q(module) + "&limit=" + page + (after === null ? "" : "&after=" + q(after)), raw]);
    const m = raw.modules.find((x) => x.id === module);
    got += m.items.length;
    after = m.more;
    if (after === null || m.items.length === 0 || got >= limit) break;
  }
  return out;
}

/// The 31 readings, two seconds apart from `from`, the sampler of `topics.ts` `#sampleNet` makes the fixture's 30 samples
/// of (`real-size.ts` `netOf`): each one's round trip the sample's, its bytes on by the sample's rates for two seconds,
/// 40 packets sent each with the sample's lost; the last the fixture's reading itself (`net`).
function timedReadings(sampled, last, from) {
  const n = sampled.samples.length;
  const readings = [];
  let rx = last.rxBytes, tx = last.txBytes, todayRx = last.today[0], todayTx = last.today[1], sent = last.packets.sent, lost = last.packets.lost;
  readings.push({ at: from + n * 2000, reading: last });
  for (let k = n - 1; k >= 0; k--) {
    const s = sampled.samples[k];
    rx -= 2 * s.rxBps; tx -= 2 * s.txBps; todayRx -= 2 * s.rxBps; todayTx -= 2 * s.txBps; sent -= s.sent; lost -= s.lost;
    const rtt = k === 0 ? s.rttMs : sampled.samples[k - 1].rttMs;
    readings.push({ at: from + k * 2000, reading: { ...last, rttMs: rtt, rxBytes: rx, txBytes: tx, today: [todayRx, todayTx], packets: { ...last.packets, sent, lost } } });
  }
  readings.sort((a, b) => a.at - b.at);
  for (let k = 0; k < n; k++) readings[k + 1].reading = { ...readings[k + 1].reading, rttMs: sampled.samples[k].rttMs };
  return readings;
}

/// What the Pion core is told for a run, in order, up to the app asking its topics (`asked`, subscribed with these ids).
function steps(h, long) {
  const out = [];
  const call = (op, args) => out.push({ op, args });
  const wire = (msg) => call("core.wire", { msg });
  const rows = [...fixtureOf(h), ...more(h.base)].filter(([topic]) => !(topic.topic === "letters" && topic.things === true));
  const accountRecords = records(h.base);
  const me = accountRecords.find(([table, key]) => table === "me" && key === "s1")[2];
  call("sql.run", { sql: "INSERT OR REPLACE INTO workspace_pref (workspace, key, json) VALUES (?, ?, ?)", params: ["ws", "heard:" + CHAT.station, JSON.stringify(HEARD)] });
  call("budget.open", { workspace: "ws", station: "ws/maple", email: h.t.views.me("ws").email, sub: me.user.sub, openAccount: true, live: true, startMs: h.base + 1 - NET_MS, randomSeed: 13, online: UP, me });
  call("budget.cloudWorkspace", { value: rows.find(([topic]) => topic.topic === "workspace" && topic.workspace === "ws")[1], shortFixtureIds: true });
  call("budget.changelog", { fixtureClock: true, record: { seen: CHANGELOG_SEEN, feed: changelogFeed(h.base) } });
  wire({ id: 9000, call: "client.device", params: CHANGELOG_DEVICE });
  // (this device's own prefs as its app set them: its chats' side-panel tabs, `prefs.set`)
  const prefs = rows.find(([topic]) => topic.topic === "prefs")?.[1];
  if (prefs) wire({ id: 9001, call: "prefs.set", params: prefs });
  for (const [index, station] of UP.entries()) {
    const input = rows.filter(([topic]) => topic.station === station);
    const replies = input.flatMap(([topic, body]) => { const r = response(topic, body, h.base + 1); return r === null ? [] : Array.isArray(r[0]) ? r : [r]; });
    // (a search asked again as what the station holds changed, `again=1` (`station/sync.ts:1667`): answered as it was)
    for (const [topic, body] of input) {
      if (topic.topic === "stationSearch") replies.push([response(topic, body, h.base + 1)[0] + "&again=1", body]);
    }
    // (its lists as `read` keeps them whole (`/threads`, `/sessions`), a thread's summary (`#threadSummary`) and its
    // entries by number (`channel-kinds.ts` `ENTRIES`), as the station answers a chat opened)
    // (the chat's thread's summary the one `complete` gave the TS core: `chatSummary`)
    const summary = chatSummary(h);
    for (const [topic, body] of input) {
      const list = topic.topic === "threads" && station === CHAT.station ? body.map((t) => (t.id === CHAT.thread ? summary : t)) : body;
      if (topic.topic === "threads" || topic.topic === "sessions") replies.push(["/" + topic.topic, list]);
      if (topic.topic === "threads") for (const t of list) replies.push(["/threads/" + t.id, t]);
    }
    // (an agent's detail names its threads as their summaries: the chat's thread's the same `chatSummary`)
    for (const r of replies) {
      if (r[0].startsWith("/sessions/") && Array.isArray(r[1]?.threads)) r[1] = { ...r[1], threads: r[1].threads.map((t) => (t.id === CHAT.thread && station === CHAT.station ? summary : t)) };
    }
    // (all of a thread's entries the station keeps: its page's, and those the letters topic holds of it from its first,
    // `topics.ts` `#letters`, which a chat's letters and things are read of; the chat's thread whole, `chatThread`)
    const kept = new Map();
    for (const [topic, body] of input) {
      if (topic.topic !== "thread" && topic.topic !== "letters") continue;
      const t = kept.get(topic.thread) ?? { byN: new Map(), last: 0 };
      for (const e of body.entries ?? []) t.byN.set(e.n, e);
      t.last = Math.max(t.last, topic.topic === "thread" ? body.last ?? 0 : 0, ...(body.entries ?? []).map((e) => e.n));
      kept.set(topic.thread, t);
    }
    if (station === CHAT.station) {
      const whole = chatThread(h);
      const t = kept.get(CHAT.thread) ?? { byN: new Map(), last: 0 };
      for (const e of whole.entries) t.byN.set(e.n, e);
      t.last = Math.max(t.last, whole.last);
      kept.set(CHAT.thread, t);
    }
    const threads = [...kept].map(([thread, t]) => ({ thread: String(thread), entries: [...t.byN.keys()].sort((a, b) => a - b).map((n) => t.byN.get(n)), last: t.last }));
    if (station === "ws/maple") replies.push(["/screens", screensOf(h.base)], ["/terminals", { terminals: [], outdated: false }]);
    // (the chat peeked at, as its station answers its card: `peekRow`)
    if (station === CHAT.station) replies.push(["/chats?archived=1&session=" + q(CHAT.keys[0]), { rows: [peekRow(h)] }]);
    // (its chat list as it makes it for everyone and the viewer's marks, as the sync reads them as its link opens:
    // `sharedRead`)
    const viewer = viewerOf(h);
    replies.push(["/chats?shared=1", listedOf(h, station).map((row) => sharedOf(row, viewer))], ["/chats?marks=1&own=1", marksSaid(h, station)]);
    replies.push(["/devices", devicesSaid(h.base, index)]);
    // (the person's Git identity in the workspace as each station keeps it, station/src/git-identity/module.ts GET
    // /git-identities: set once a day before, the same on every station)
    replies.push(["/git-identities", GIT_IDENTITY(h.base, h.t.views.me("ws").email)]);
    const memberships = accountRecords.find(([table, key]) => table === "memberships" && key === station)?.[2];
    if (memberships) replies.push(["/workspaces", memberships]);
    replies.push(["/presets/others", { records: station === "ws/maple" ? othersPresetsOf(h.base) : [] }]);
    const sampled = input.find(([topic]) => topic.topic === "net")?.[1];
    const net = sampled && meshNet(sampled);
    const way = input.find(([topic]) => topic.topic === "way")?.[1];
    // (resumed from where the device heard it last, so its lists are not read afresh: `events.ts` `RESUMED`/`HEAD`;
    // the running sessions' rates its snapshot opens with: `LIVE_RATES`, `live` `{type: "rate"}`)
    const stream = station === CHAT.station ? {
      headers: [{ name: "stillfail-live-rates", value: "1" }, { name: "stillfail-resumed", value: "1" }, { name: "stillfail-head", value: HEARD }],
      first: Array.from({ length: 20 }, (_, i) => `event: live\ndata: ${JSON.stringify({ key: `live-${i}`, type: "rate", tokensPerSecond: 10 + i })}\n\n`).join(""),
    } : undefined;
    const netReadings = sampled ? timedReadings(sampled, net, h.base + 1 - NET_MS) : undefined;
    // (what still.fail uses of the chat's station's machine, asked as events while shown: `sync.ts` `resourcesWatch`)
    const streams = station === CHAT.station ? [{ path: "/resources", event: "resources" }] : undefined;
    call("budget.stationReplies", { station, workspace: "ws", replies: replies.map(([p, body]) => ({ path: p, body })), net, way, stream, threads, netReadings, streams });
  }
  for (const [topic, body] of rows) {
    if (topic.topic === "link" && body.state === "offline") call("budget.link", { station: topic.station, state: body.state });
  }
  // (its connection's card shown over the minute its figures were read, then the pages asked)
  wire({ id: 5000, subscribe: { topic: "stationNet", station: CHAT.station }, keyed: true });
  call("budget.advance", { ms: NET_MS });
  const asked = [];
  let id = 1;
  for (const [name, subscribe] of Object.entries(ASKED)) {
    if (LONG.has(name) !== long) continue;
    if (WINDOWS[name]) {
      const { topic, ...params } = subscribe;
      wire({ id: 1000 + id, call: "chats.window", params: { ...params, rows: WINDOWS[name] } });
    }
    wire({ id, subscribe, keyed: true });
    asked.push({ name, id, subscribe });
    id++;
  }
  for (const [topic, body] of rows) {
    // (the chat's thread is held whole as both cores start, `complete`: nothing of it is told again as said now)
    if (!UP.includes(topic.station) || !["host", "live", "presets", "letters", "jobs"].includes(topic.topic)) continue;
    if (topic.topic === "live") {
      const key = topic.key;
      for (const data of [
        { key, type: "timeline", start: body.first, entries: body.timeline, usage: body.usage },
        { key, type: "steps", steps: body.steps, phase: { phase: body.phase.phase, elapsedMs: h.base + 1 - body.phase.since } },
        { key, type: "work", tasks: body.tasks.map((task) => ({ ...task, elapsedMs: h.base + 1 - task.since })), plan: body.plan },
      ]) call("budget.stationEvent", { station: topic.station, event: "live", body: data });
      continue;
    }
    if (topic.topic === "jobs") { call("budget.stationJobs", { station: topic.station, body }); continue; }
    // (the station tells a thread's letters as `{ id, letters }`: station/src/api/events.ts tellSaid)
    const data = topic.topic === "letters" ? { id: topic.thread, letters: body.letters } : body;
    call("budget.stationEvent", { station: topic.station, event: topic.topic, body: data });
  }
  call("budget.advance", { ms: 199 });
  // (the rig's notices as they were told, `NOTICED`: of the rows held before the station's list was read, `sharedRead`)
  for (const station of UP) {
    const list = NOTICED.get(h).get(station);
    call("budget.noticesChanged", { station, rows: list.map((row) => ({
      id: row.id,
      before: { ...row, last: row.last ? { ...row.last, seq: row.last.seq - 1 } : null, card: undefined, decision: undefined },
      after: row,
    })) });
  }
  call("budget.advance", { ms: 100 });
  if (long) {
    // (the chat's station's screens shown beside it, as the rig's own `screens` (real-size-asked.ts `pageOwners`) always
    // answers them: a station's screens are read only while something shows them, `sync.ts` `SHOWN_BY`)
    wire({ id: 6999, subscribe: { topic: "screens", station: CHAT.station }, keyed: true });
    call("budget.advance", { ms: 100 });
    // (six pages: the chat gone back to five pages before its latest, the app's `chat.older` each, as `topics.ts`
    // `older` takes it (a page of entries before its window each, the window at most `WINDOW` of its messages, what
    // goes past it at the other end); the rig holds `real-size.ts` `chatPage(now, CHAT_MESSAGES)` set whole instead: it
    // has no station topics to go back with)
    for (let i = 0; i < 5; i++) {
      wire({ id: 7000 + i, call: "chat.older", params: { station: CHAT.station, thread: CHAT.thread } });
      call("budget.advance", { ms: 100 });
    }
  }
  return { steps: out, asked };
}

/// A station's event, as the Pion core is told it.
const event = (station, name, body) => ({ op: "budget.stationEvent", args: { station, event: name, body } });
/// The chat's agent's `live` events of a live value as the station tells them (its timeline, its steps, its work), at
/// `now` (`steps`' own).
const liveEvents = (station, key, body, now) => [
  event(station, "live", { key, type: "timeline", start: body.first, entries: body.timeline, usage: body.usage }),
  event(station, "live", { key, type: "steps", steps: body.steps, phase: { phase: body.phase.phase, elapsedMs: now - body.phase.since } }),
  event(station, "live", { key, type: "work", tasks: body.tasks.map((task) => ({ ...task, elapsedMs: now - task.since })), plan: body.plan }),
];

/// A station's chat list told by key as the TS sync took it (`sharedTold`, `SAID_SHARED`): each row it makes for everyone
/// that changed (`chat-shared`, `sharedOf`) and each it no longer lists (`chat-shared-removed`).
function rowsTold(h) {
  const said = SAID_SHARED.get(h);
  if (said === undefined) return [];
  SAID_SHARED.delete(h);
  return [
    ...said.rows.map((row) => event(said.station, "chat-shared", row)),
    ...said.gone.map((id) => event(said.station, "chat-shared-removed", { id })),
  ];
}

/// The chat's agent's message (`said`, `messageAdded`'s) as its station tells it (`station/src/api/events.ts` `case
/// "thread"`): the entry said, `thread` `{ id, entries }`, and its row as its list now makes it (`rowsTold`); its
/// thread's summary and list as its station answers them after, `GET /threads/1001`, `GET /threads`.
function agentTold(h, said) {
  const page = said.find(([topic]) => topic.topic === "thread")[1];
  const list = said.find(([topic]) => topic.topic === "threads")[1];
  const rows = said.find(([topic]) => topic.topic === "chatRows")[1];
  const summary = list.find((t) => t.id === CHAT.thread);
  return [
    { op: "budget.stationReply", args: { station: CHAT.station, path: "/threads/" + CHAT.thread, body: summary } },
    { op: "budget.stationReply", args: { station: CHAT.station, path: "/threads", body: list } },
    event(CHAT.station, "thread", { id: CHAT.thread, entries: [page.entries.at(-1)] }),
    ...rowsTold(h),
  ];
}

/// What a cause tells the Pion core, raw, as its stations or the cloud would (each beside the rig's `CAUSES` entry it
/// stands for, `at` when it was told): `null` where none is given yet, which the replay fails as a lost cause.
/// What a station answers `path` from now on.
const reply = (path, body, station = CHAT.station) => ({ op: "budget.stationReply", args: { station, path, body } });
const TOLD = {
  // (the chat of four weeks: what is said in it as its station tells a thread's entries, `thread` `{ id, entries }`)
  agent: ({ base }) => [1, 2].map((more) => event(OUTLINED.station, "thread", { id: OUTLINED.thread, entries: [outlinedWorking(base, more)[1]] })),
  attachmentRevision: (h) => {
    const { station, thread } = OUTLINED;
    const threads = fixtureOf(h).find(([topic]) => topic.topic === "threads" && topic.station === station)[1];
    const summary = threads.find((row) => row.id === thread);
    return attachmentChange(station, summary, outlinedRevision(h.base), reply, event);
  },
  edit: ({ base }, _long, at) => [event(OUTLINED.station, "thread", { id: OUTLINED.thread, entries: [outlinedEdit(base, at)[1]] })],
  said: ({ base }, _long, at) => [event(OUTLINED.station, "thread", { id: OUTLINED.thread, entries: [outlinedSaid(base, at)[1]] })],
  // (the dev server's log a line longer, as its `job-log` event says it for each way it is asked: station/sync.ts)
  line: ({ base }) => JOB_LOG_LINES.map((lines) => {
    const now = jobLogOf(base, lines, 1);
    return event(CHAT.station, "job-log", { id: JOB, lines, text: now.text, outputAt: now.outputAt });
  }),
  step: ({ base }, _long, at) => liveEvents(CHAT.station, CHAT.keys[0], liveStepped(base, at), at),
  // (the chat's agent's message, its picture and pull request, as the `thread` event tells it)
  thing: (h, _long, at) => agentTold(h, messageAdded(h.base, at, h.chat, thingSaid(at))),
  // (a letter more: the `letters` event `{ id, letters }` with it)
  letter: ({ base }) => [event(CHAT.station, "letters", { id: CHAT.thread, letters: lettersHeld(base, LETTERS_COUNT + 1).letters.slice(LETTERS_COUNT) })],
  // (each job as its `job` event says it)
  job: ({ base }, _long, at) => jobsMoved(base, at).map((j) => event(CHAT.station, "job", j)),
  // (the station's screens as its `screens` event says them)
  screen: ({ base }, _long, at) => [event(CHAT.station, "screens", screensMoved(base, at))],
  // (the folder as Maple lists it now, and its watch's `changed`: sync.ts `driveWatch` reads it again)
  file: ({ base }, _long, at) => {
    const where = "?root=" + q(DRIVE.root) + "&path=" + q(DRIVE.path);
    return [
      { op: "budget.stationReply", args: { station: DRIVE.station, path: "/drive/list" + where, body: driveAdded(base, at) } },
      { op: "budget.streamEvent", args: { station: DRIVE.station, path: "/drive/watch" + where, event: "changed", body: {} } },
    ];
  },
  // (Maple's GET /move as it answers now, and its `move` event: what is shown read again)
  moving: ({ base }) => [
    ...MOVES_ASKED.flatMap((a) => moveReplies({ topic: "stationMove", station: CHAT.station, ...a }, base, 1)
      .map(([at, body]) => ({ op: "budget.stationReply", args: { station: CHAT.station, path: at, body } }))),
    event(CHAT.station, "move", {}),
  ],
  // (a session more: its `session` event, its summary; and its overview's, the connect's count of sessions)
  session: ({ base }, _long, at) => {
    const [[, list], [, overview]] = sessionMade(base, at);
    return [event(CHAT.station, "session", list.at(-1)), event(CHAT.station, "overview", overview)];
  },
  minute: () => [],
  // (the latest message of the opened chat's sub-chat told again, as its station's `thread` event says it (a SEARCHED event,
  // `station/sync.ts:229`, `:2826`): the searches of the station shown asked again `SEARCH_STALE_MS` after (`:261`,
  // `#searchStale` `:1687`, `MS.subchat`; asked `again=1`, `:1667`), its `/search` answering the newer hit, real-size-asked.ts
  // `subchat`)
  subchat: (h, _long, at) => {
    const found = subchatSearchOf(at, 3);
    const hit = found.groups[0].hits[0];
    const row = listedOf(h, CHAT.station).find((r) => r.session === hit.chat);
    // (its latest message as its row says it, told again: nothing new held of it, only the searches asked again)
    const last = row.last;
    const entry = {
      thread: row.thread, n: last.seq, kind: "message", ts: `${row.thread}.${String(last.seq).padStart(6, "0")}`, at: last.createdAt,
      authorKind: last.authorKind, author: last.author, authorName: last.authorName, text: last.text,
    };
    return [
      { op: "budget.stationReply", args: { station: CHAT.station, path: "/search?q=" + q(SEARCH) + "&kinds=" + q("chat,message") + "&limit=200&again=1", body: found } },
      event(CHAT.station, "thread", { id: row.thread, entries: [entry] }),
    ];
  },
  // (a chat of the viewer's came to wait on a card: its row as Maple tells it, real-size-asked.ts `card`; the notice its
  // row makes the Pion core makes of the row's change as it is told, `cc_station_hooks.pion` `notices_rows_changed`,
  // as core.ts's attention does)
  card: (h) => rowsTold(h),
  // (a chat archived by Maple's archiving: its row gone from the list, as the station tells it)
  archived: (h) => rowsTold(h),
  // (a chat named by its agent: its row told again)
  renamed: (h) => rowsTold(h),
  // (the chats' lists scrolled near their foot: each told a window a step more, as the app calls `chats.window`)
  grown: () => Object.entries(WINDOWS).map(([name, rows], i) => {
    const { topic, ...params } = ASKED[name];
    return { op: "core.wire", args: { msg: { id: 9100 + i, call: "chats.window", params: { ...params, rows: rows + WINDOW_STEP, ...(WINDOW_GROUPS[name] ?? {}) } } } };
  }),
  // (a cold start's `POST /changed/shared` answered with nothing changed: no rows, none gone)
  sharedDelta: () => [{ op: "budget.sharedDelta", args: { station: CHAT.station, rows: [], gone: [] } }],
  // (the chat's agent writing on, as its station tells it (`station/src/api/events.ts` `case "thread"`): the entry said,
  // `thread` `{ id, entries }`, and its row as its list now makes it, `chat-shared`; its thread's summary and list as
  // its station answers them after, `GET /threads/1001`, `GET /threads` (`messageAdded`, what the rig is told, made at
  // the cause's time))
  message: (h, _long, at) => agentTold(h, messageAdded(h.base, at, h.chat)),
  // (Willow gone: nothing it is asked is answered, its event stream ended)
  down: () => [{ op: "budget.stationDown", args: { station: DOWN_STATION } }],
  // (Maple's usage read again: its `usage` event, `GET /usage` answering what it counts now, real-size-asked.ts `usage`)
  usage: (h) => [
    { op: "budget.stationReply", args: { station: CHAT.station, path: "/usage", body: usageRead(h.base) } },
    { op: "budget.stationEvent", args: { station: CHAT.station, event: "usage", body: {} } },
  ],
  // (its current workload bucket moved on: its `workload` event, `GET /usage/workload` of each window shown answering
  // the bucket's new figures, real-size-asked.ts `workload`)
  workload: (h) => [
    ...[7, 30].map((days) => {
      const w = workloadWindow(days, undefined, h.base, () => 0);
      return { op: "budget.stationReply", args: { station: CHAT.station, path: "/usage/workload?from=" + w.from + "&to=" + w.to + "&stepMs=" + w.stepMs, body: workloadOf(h.base, 0, days, 1) } };
    }),
    { op: "budget.stationEvent", args: { station: CHAT.station, event: "workload", body: {} } },
  ],
  // (each of the twenty sessions putting out a token a second more, as the stream tells their rates: `live`
  // `{type: "rate"}`, real-size-asked.ts `rates`)
  rates: () => Array.from({ length: 20 }, (_, i) => ({ op: "budget.stationEvent", args: { station: CHAT.station, event: "live", body: { key: `live-${i}`, type: "rate", tokensPerSecond: 11 + i } } })),
  // (its `host` event: station/src/api/host.ts, as station/sync.ts takes it)
  host: (h, long, at) => [event(CHAT.station, "host", hostReading(at, 0, 0.83))],
  // (its overview told again whole, its `overview` event: station/sync.ts `case "overview"`)
  quota: (h, long, at) => [event(CHAT.station, "overview", quotaChanged(h.base, at, 0))],
  decided: (h, long, at) => [event(CHAT.station, "overview", overviewMoved(h.base, at, "decided"))],
  updating: (h, long, at) => [event(CHAT.station, "overview", overviewMoved(h.base, at, "updating"))],
  machine: (h, long, at) => [event(CHAT.station, "overview", overviewMoved(h.base, at, "machine"))],
  login: (h, long, at) => [event(CHAT.station, "overview", overviewMoved(h.base, at, "login"))],
  archiving: (h, long, at) => [event(CHAT.station, "overview", overviewMoved(h.base, at, "archiving"))],
  off: ({ t }) => [event(CHAT.station, "overview", t.data.get({ topic: "overview", station: CHAT.station }))],
  // (Willow's overview told again whole: the Telegram code used by a second person)
  telegramPaired: (h) => [event("ws/willow", "overview", telegramMoved(h.base))],
  // (the workspace as the cloud lists it again: its `workspace` event read, GET /v1/workspaces/:id)
  member: (h) => [{ op: "budget.cloudWorkspace", args: { value: memberJoined(h.base), shortFixtureIds: true } }],
  // (its `devices` event: station/src/api/devices.ts)
  device: (h, long, at) => [event(CHAT.station, "devices", devicesAdded(h.base, at))],
  // (its `presets` event, station/src/api/events.ts: its presets read again where shown, GET /presets; others' while
  // shown, GET /presets/others; the person's records carried, GET /presets/kept)
  preset: (h, long, at) => [reply("/presets", presetsChanged(h.base, at)), event(CHAT.station, "presets", {})],
  others: (h, long, at) => [reply("/presets/others", { records: othersPresetsChanged(h.base, at) }), event(CHAT.station, "presets", {})],
  carried: (h, long, at) => [reply("/presets/kept", { records: Object.values(presetRecordsChanged(h.base, at).records) }), event(CHAT.station, "presets", {})],
  // (its `boardDrafts` event naming the workspace: the person's drafts carried, GET /board/drafts, views/board-drafts.ts)
  boardDraft: (h, long, at) => [
    reply("/board/drafts", { drafts: Object.values(boardDraftsChanged(h.base, at).drafts), files: boardDraftsChanged(h.base, at).files.maple ?? [] }),
    event(CHAT.station, "boardDrafts", { workspace: "ws" }),
  ],
  // (its `projects` event naming the workspace, `PROJECTS.jsonl` changed, and its GET /projects/info as it would answer
  // it: neither core asks it of a station that keeps no projects, `RUN.projectInfo`)
  projectInfo: (h, long, at) => [
    reply("/projects/info", { projects: {
      monoid: { note: "still.fail client core, station and classification", refs: ["github.com/AFK-surf/monoid"], updatedAt: at },
      invar: { note: "Pion GPU UI framework", refs: ["github.com/AFK-surf/invar"], updatedAt: at - 1000 },
    } }),
    event(CHAT.station, "projects", { workspace: "ws" }),
  ],
  // (still.fail cloud says a release is out: the changelog's feed read again, answered with an entry more)
  // (Maple's machine as its `/resources` stream tells it, and one more reading of the connection to it: `RUN.sample`;
  // GET /resources answering that reading from then on, as the station's `followed` answers its latest: the stream,
  // silent `RESOURCES_SILENT_MS`, is opened again and told what it answers first, never the rig's first reading)
  sample: (h) => [
    reply("/resources", resourcesOf(h.base, 0, 1)),
    { op: "budget.streamEvent", args: { station: CHAT.station, path: "/resources", event: "resources", body: resourcesOf(h.base, 0, 1) } },
    { op: "budget.netReading", args: { station: CHAT.station, ...h.net.readings.at(-1) } },
  ],
  release: (h, long, at) => [{ op: "budget.changelog", args: { fixtureClock: true, record: { seen: CHANGELOG_SEEN, feed: changelogFeed(h.base) }, feed: changelogReleased(h.base, at) } }],
};

// ── the corpus ──

/// `causes`: false for the scale gate's (`--to`), which replays each run to its pages' first values alone: no cause, no
/// second rig a run. `profile`: what each part took, said on stderr (`CORPUS_PROFILE=1`).
async function corpusOf({ causes = true, seeded = true } = {}) {
  const profile = process.env.CORPUS_PROFILE === "1";
  let t = performance.now();
  const took = (what) => {
    const now = performance.now();
    if (profile) process.stderr.write(`corpus: ${what} ${Math.round(now - t)} ms\n`);
    t = now;
  };
  // (`secure`: the pages held to the secure corpus, `real-size-secure.mjs`, with the causes that change them)
  // (`secureFields`: the fields of pages held to it, by page)
  const corpus = { version: CORPUS_VERSION, apart: APART, secure: SECURE_NAMES, secureFields: SECURE_FIELDS_OF, chained: true, runs: {}, causes: [] };
  const seeds = {};
  for (const [run, long] of Object.entries(RUNS)) {
    const { h, first, at } = await rig(long);
    took(`${run} rig`);
    try {
      if (seeded) seeds[run] = await seed(h);
      took(`${run} seed`);
      const { steps: s, asked } = steps(h, long);
      corpus.runs[run] = { steps: s, asked, at, first: Object.fromEntries(asked.map(({ name }) => [name, first.get(name)])) };
      took(`${run} steps`);
    } finally {
      h.t.store.runner.shutdown();
    }
  }
  // Willow stays down once lost. Only Maple's attachment correction follows, keeping every earlier sample at its
  // original time. Each cause records what it sends each page it reaches and what the pages then hold. One rig a run,
  // not one a cause (real-size-asked.ts `causesOfAll`), so the replay opens each run once.
  const order = [...Object.keys(CAUSES).filter((cause) => cause !== "down" && cause !== "modelToggle" && cause !== "attachmentRevision"), "down", "attachmentRevision"];
  for (const [run, long] of causes ? Object.entries(RUNS) : []) {
    const { h, first } = await rig(long);
    try {
      // (what each page holds as its subscription was told: its first value, each message applied)
      const holds = new Map(h.names.map((name) => [name, first.get(name)?.value]));
      const told = (by) => {
        const changed = new Map();
        h.names.forEach((name, i) => {
          const messages = by.get(i + 1);
          if (messages === undefined) return;
          let value = holds.get(name);
          for (const m of messages) value = "value" in m ? m.value : "delta" in m ? applyKeyed(value, m.delta) : value;
          holds.set(name, value);
          changed.set(name, (changed.get(name) ?? 0) + messages.length);
        });
        return changed;
      };
      /// What went out once `f` was done and `ms` passed: the pages' own told what they hold now, the rest by id.
      const during = async (f, ms = 100) => {
        told(new Map(h.t.host.takeEmitted().filter(([, m]) => m.id <= h.names.length).map(([, m]) => [m.id, [m]])));
        h.t.host.takeEmitted();
        await f();
        // (in 10 ms steps: what a timer wakes runs at its step's end, and the Pion replay runs it at the timer's own
        // time. A page made again as the minute moves on says its times in words of then; 100 ms steps put that up to
        // 100 ms later than the Pion core's, past a half second's rounding: `31 秒前` here, `30 秒前` there)
        await h.t.host.time.pass(ms, 10);
        const out = new Map();
        for (const [, m] of h.t.host.takeEmitted()) out.set(m.id, [...(out.get(m.id) ?? []), m]);
        return out;
      };
      let id = 10_000;
      for (const cause of order) {
        const c = CAUSES[cause];
        if (long && !c.long) continue;
        const kept = [];
        const keeping = KEPT_CAUSES.has(cause) ? h.names.filter((name) => KEPT.has(ASKED[name].topic)) : [];
        // (each subscribed as the app asks it and let go of, keeping what it was sent: topic-bytes.test.ts)
        for (const name of keeping) {
          const at = ++id;
          const sub = await during(() => h.t.store.subscribe(1, at, topicOf(name), true));
          told(sub);
          const m = sub.get(at)?.find((m) => "value" in m);
          const gone = await during(() => h.t.store.unsubscribe(1, at, true));
          told(gone);
          const v = gone.get(at)?.find((m) => typeof m.v === "string");
          if (m === undefined || v === undefined) throw new Error(`${name}/${cause}: nothing kept`);
          kept.push({ name, at, v: v.v });
        }
        // (what came before the cause, the clock moved on to it: held, not the cause's)
        told(new Map(h.t.host.takeEmitted().filter(([, m]) => m.id <= h.names.length).map(([, m]) => [m.id, [m]])));
        const before = h.t.host.nowMs();
        const by = await during(() => (RUN[cause] ?? c.run)(h), MS[cause] ?? c.ms ?? 1000);
        const asked = h.t.host.nowMs();
        const after = {};
        for (const [name, messages] of told(by)) after[name] = { messages, value: holds.get(name) };
        const again = [];
        for (const { name } of kept) {
          const fresh = ++id;
          // (when it was asked again: the clock goes on as each before it was, and the replay asks it then too)
          const at = h.t.host.nowMs();
          const w = await during(() => h.t.store.subscribe(1, fresh, topicOf(name), true));
          told(w);
          h.t.store.unsubscribe(1, fresh);
          const value = w.get(fresh)?.find((m) => "value" in m);
          if (value === undefined) throw new Error(`${name}/${cause}: no value asked again`);
          again.push({ name, at, value: value.value });
        }
        corpus.causes.push({ cause, run, before, asked, told: TOLD[cause]?.(h, long, before) ?? null, after, kept: again });
      }
      // (what each page holds once every cause happened)
      corpus.runs[run].last = Object.fromEntries(h.names.map((name) => [name, holds.get(name)]));
    } finally {
      h.t.store.runner.shutdown();
    }
  }
  took("causes");
  // (a step said alike in more than one run kept once: `{op, ref}`, its args in `said` by their digest)
  const said = new Map();
  for (const run of Object.values(corpus.runs)) {
    for (const step of run.steps) said.set(JSON.stringify(step.args), (said.get(JSON.stringify(step.args)) ?? 0) + 1);
  }
  corpus.said = {};
  for (const run of Object.values(corpus.runs)) {
    run.steps = run.steps.map(({ op, args }) => {
      const text = JSON.stringify(args);
      if (said.get(text) < 2 || text.length < 1024) return { op, args };
      const ref = createHash("sha256").update(text).digest("hex").slice(0, 16);
      corpus.said[ref] = args;
      return { op, ref };
    });
  }
  return { corpus, seeds };
}

/// `made` with the random ids the core made (src/ids.ts `localId`) said as `had` says them, the n-th of a kind met as
/// the n-th `had` met (`steady`'s order), and the steps' references to what is said twice made again of what they
/// refer to: so the same rig writes the same corpus.
function idsKept(had, made) {
  const before = new Map();
  steady(had, before);
  const now = new Map();
  steady(made, now);
  const named = new Map([...before].map(([id, name]) => [name, id]));
  const to = new Map([...now].filter(([, name]) => named.has(name)).map(([id, name]) => [id, named.get(name)]));
  const kept = JSON.parse(JSON.stringify(made).replace(/\b[a-z]+-[0-9a-f]{18}\b/g, (id) => to.get(id) ?? id));
  const refs = new Map();
  const said = {};
  for (const [ref, args] of Object.entries(kept.said ?? {})) {
    const again = createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16);
    refs.set(ref, again);
    said[again] = args;
  }
  kept.said = said;
  for (const run of Object.values(kept.runs)) run.steps = run.steps.map((step) => ("ref" in step ? { op: step.op, ref: refs.get(step.ref) } : step));
  return kept;
}

holdLanguage();
const mode = process.argv[2] ?? "";
// (`--check` compares the corpus alone: the account databases it starts from are neither made nor packed there)
const { corpus, seeds } = await corpusOf({ causes: mode !== "--to", seeded: mode !== "--check" });
// (the scale gate's, read once on this machine: packed at the fastest brotli, not the checked-in corpus's smallest)
const pack = mode === "--to" ? (bytes) => brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } }) : packed;
const t0 = performance.now();
// (nor is anything packed for `--check`: Brotli at its most was two thirds of its time)
const zipped = mode === "--check" ? null : pack(Buffer.from(JSON.stringify(corpus)));
const zippedSeeds = mode === "--check" ? {} : Object.fromEntries(Object.entries(seeds).map(([run, bytes]) => [run, pack(bytes)]));
if (process.env.CORPUS_PROFILE === "1") process.stderr.write(`corpus: packed ${Math.round(performance.now() - t0)} ms\n`);
if (mode === "--to") {
  // (the corpus of the workspace at the size this thread was given (real-size.ts `Size`, its `workerData.realSize`), written
  // where the scale gate asks: test/pion-scale-gate.test.mjs, never checked in)
  const to = process.argv[3];
  mkdirSync(to, { recursive: true });
  writeFileSync(path.join(to, "corpus.json.br"), zipped);
  for (const [run, bytes] of Object.entries(zippedSeeds)) writeFileSync(path.join(to, `${run}.sqlite.br`), bytes);
} else if (mode === "--write") {
  mkdirSync(REAL_SIZE_DIR, { recursive: true });
  // (the ids the core makes at random kept as the corpus checked in says them, where they stand in the same places:
  // what is written differs from it only where the rig makes something else)
  const at = new URL("corpus.json.br", REAL_SIZE_DIR);
  const kept = existsSync(at) ? idsKept(JSON.parse(unpacked(readFileSync(at))), corpus) : corpus;
  writeFileSync(at, packed(Buffer.from(JSON.stringify(kept))));
  for (const [run, bytes] of Object.entries(zippedSeeds)) writeFileSync(new URL(`${run}.sqlite.br`, REAL_SIZE_DIR), bytes);
  const total = readFileSync(at).length + Object.values(zippedSeeds).reduce((n, b) => n + b.length, 0);
  console.log(`wrote the real-size corpus: ${(total / 1024).toFixed(1)} KB (corpus ${(readFileSync(at).length / 1024).toFixed(1)} KB)`);
} else if (mode === "--check") {
  const had = JSON.parse(unpacked(readFileSync(new URL("corpus.json.br", REAL_SIZE_DIR))));
  // (the ids the core makes at random, `src/ids.ts` `localId`, named as the replay names them: `steady`)
  const diff = [...differences(steady(had), steady(JSON.parse(JSON.stringify(corpus))))];
  if (diff.length > 0) {
    console.error(`the real-size corpus differs from what is checked in (rerun with --write):\n${diff.slice(0, 40).map(([at, [a, b]]) => `  ${at}: ${a} → ${b}`).join("\n")}`);
    process.exit(1);
  }
  console.log("the real-size corpus is what the rig makes");
} else {
  const dir = mkdtempSync(path.join(os.tmpdir(), "real-size-pion-"));
  const pion = buildPion(dir);
  const seedDir = mkdtempSync(path.join(os.tmpdir(), "real-size-seeds-"));
  try {
    for (const [run, bytes] of Object.entries(zippedSeeds)) writeFileSync(path.join(seedDir, `${run}.sqlite.br`), bytes);
    const faults = await replayed(pion, JSON.parse(JSON.stringify(corpus)), new URL(`file://${seedDir}/`), process.env.REAL_SIZE_OUT ?? null);
    for (const f of faults) console.log(JSON.stringify({ at: f.at, diff: f.diff.slice(0, 12) }));
    const firsts = Object.values(corpus.runs).reduce((n, r) => n + r.asked.length, 0);
    const firstFaults = faults.filter((f) => Object.keys(corpus.runs).some((run) => f.at.startsWith(run + "/") && !f.at.startsWith(run + "/last/"))).length;
    const last = faults.filter((f) => f.at.includes("/last/")).length;
    console.log(`first values ${firsts - firstFaults}/${firsts}; causes and kept: ${faults.length - firstFaults - last} differ; pages unlike theirs once all happened: ${last}`);
  } finally {
    pion.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(seedDir, { recursive: true, force: true });
  }
}
