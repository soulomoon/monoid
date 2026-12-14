// Fixture shaped as fx 0.0.20 (Vercel's) answers, its lines copied from the real binary's (`fx acp`, `fx status --json`,
// `fx doctor auth --json`, `fx login google`):
// - `acp`: initialize answers fx's capabilities (`sessionCapabilities.resume`, `systemPrompt`, `_meta.fx.steering`); one
//   with no credential (FAKE_FX_AUTH=missing) is refused with fx's own -32600. session/new takes a `systemPrompt` of at
//   most 64 KiB (more is -32602) and answers `configOptions` (provider, model, mode, effort, by category);
//   session/resume answers them again for a session it keeps (-32602 `Session not found` else), saying nothing of its
//   history; session/set_config_option sets `model` or `effort` by the option's id and answers the options (an unknown
//   model -32602). It keeps a session only once prompted, as fx does: `<FX_HOME>/sessions/v2/<id>/log.jsonl`. A prompt
//   says `<model> <effort>` and, with the text it was given, what system prompt the session began with
//   (`system:<text>`), a `usage_update`, and its answer's `usage`; FAKE_FX_FAIL: the model says FAKE_FX_SAID (if any),
//   then fx says why the turn failed in a message of its own (FAKE_FX_FAIL's text, `1`: a key refused) and answers
//   `refusal` with no usage, as fx does. FAKE_FX_HANG: a prompt is answered only on `session/cancel` (`cancelled`).
// - `status --json`, `doctor auth --json`: what fx says of its credential (FAKE_FX_AUTH: `missing`, `refused`, or one
//   that works, its source's name as fx says it: `Google AI Ultra plan`, the default).
// - `login google`: prints Google's link and waits for the callback URL on its input; one with `code=good` keeps a
//   sign-in in FX_HOME.
// - `--version`: FAKE_FX_VERSION, 0.0.20 by default.
// Its arguments and environment are written to FAKE_DUMP, its requests to FAKE_DUMP.rpc.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
const dump = process.env.FAKE_DUMP;
const args = process.argv.slice(2);
const version = process.env.FAKE_FX_VERSION || '0.0.20';
const auth = process.env.FAKE_FX_AUTH || 'Google AI Ultra plan';
const home = process.env.FX_HOME || '';
if (dump) appendFileSync(dump, JSON.stringify({ args, env: { FX_HOME: home, FX_DISABLE_KEYCHAIN: process.env.FX_DISABLE_KEYCHAIN ?? null, FX_AUTO_UPGRADE: process.env.FX_AUTO_UPGRADE ?? null, FX_PROVIDER: process.env.FX_PROVIDER ?? null, FX_NO_OPEN_BROWSER: process.env.FX_NO_OPEN_BROWSER ?? null, AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY ?? null, GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null, FX_MODEL: process.env.FX_MODEL ?? null } }) + '\n');
const GATEWAY_MISSING = 'fx needs access to Vercel AI Gateway. Run fx login to sign in, fx login vercel --api-key to use an API key, or set AI_GATEWAY_API_KEY.';
if (args[0] === '--version') {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}
if (args[0] === 'status' && args.includes('--json')) {
  const missing = auth === 'missing';
  process.stdout.write(JSON.stringify({ kind: 'status', model: 'gemini-4-hydrogen', model_origin: 'default', effort: 'auto', update_channel: 'stable', build_channel: 'stable', build_revision: '1da8221cafc4', auth: missing ? 'missing' : auth, auth_refreshable: false, ...(missing ? { auth_help: 'Gemini API key is unavailable. Set GEMINI_API_KEY; no other credential was selected.' } : {}), fx_home: home }) + '\n');
  process.exit(0);
}
if (args[0] === 'doctor' && args[1] === 'auth') {
  const check = auth === 'missing'
    ? { name: 'auth', area: 'auth', status: 'fail', detail: GATEWAY_MISSING, fix: 'fx login' }
    : auth === 'refused'
      ? { name: 'auth', area: 'auth', status: 'fail', detail: 'AI Gateway refused the credential', fix: 'fx login' }
      : { name: 'auth', area: 'auth', status: 'ok', detail: 'Google accepted the credential' };
  process.stdout.write(JSON.stringify({ kind: 'doctor', ok_count: check.status === 'ok' ? 1 : 0, warn_count: 0, fail_count: check.status === 'ok' ? 0 : 1, version, model: 'google/gemini-4-neon', auth: auth === 'missing' ? 'missing' : auth === 'refused' ? 'AI_GATEWAY_API_KEY' : auth, auth_refreshable: false, permission_mode: 'auto', agent_step_limit: 0, areas: ['auth'], checks: [check] }) + '\n');
  process.exit(check.status === 'ok' ? 0 : 1);
}
if (args[0] === 'login') {
  if (args[1] !== 'google') {
    process.stdout.write('usage: fx login [vercel|google|codex|grok] [--api-key]\n');
    process.exit(0);
  }
  const state = randomBytes(8).toString('hex');
  process.stdout.write(`Open this URL to sign in with Google:\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=x.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A45199%2Foauth2callback&response_type=code&scope=openid%20email%20profile%20https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgenerative-language.peruserquota&code_challenge_method=S256&state=${state}\n\nWaiting for browser authorization...\nPaste the full callback URL and press enter if the browser cannot reach 127.0.0.1.\n`);
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.includes(`state=${state}`) && !line.includes('state=any')) {
      process.stdout.write('Ignored callback URL for a different sign-in attempt. Paste the current callback URL or finish in the browser.\n');
      continue;
    }
    if (!line.includes('code=good')) {
      process.stderr.write('fx login: failed to sign in\n');
      process.exit(1);
    }
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'google-auth.json'), '{}\n');
    process.stdout.write('Google AI Ultra plan connected as lin@example.com\n');
    process.exit(0);
  }
  process.exit(1);
}
if (args[0] !== 'acp') process.exit(2);
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const MODELS = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash-lite'];
const EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh'];
// (what it keeps of a session: fx's own log, once it was prompted; a session never prompted only in this process)
const store = (id) => join(home, 'sessions', 'v2', id);
const kept = (id) => (existsSync(join(store(id), 'log.jsonl')) ? JSON.parse(readFileSync(join(store(id), 'log.jsonl'), 'utf8')) : undefined);
let prompted = false;
const keep = (id, s) => {
  if (!prompted) return;
  mkdirSync(store(id), { recursive: true });
  writeFileSync(join(store(id), 'log.jsonl'), JSON.stringify(s));
};
let session = '';
let model = 'gemini-4-hydrogen';
let effort = 'auto';
let system = '';
let running = null;
const configOptions = () => [
  { id: 'provider', name: 'Provider', category: 'model_config', type: 'select', currentValue: 'google', options: [{ value: 'gateway', name: 'Vercel AI Gateway' }, { value: 'google', name: 'Google' }, { value: 'codex', name: 'Codex subscription' }, { value: 'grok', name: 'Grok subscription' }] },
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: MODELS.map((m) => ({ value: m, name: m })) },
  { id: 'mode', name: 'Session Mode', description: 'Controls how the agent requests permission', category: 'mode', type: 'select', currentValue: 'full-access', options: [{ value: 'auto', name: 'Auto', description: 'Check actions with an automatic safety review instead of asking', _meta: { fx: { permissionMode: 'auto' } } }, { value: 'ask', name: 'Ask', description: 'Request permission before making any changes', _meta: { fx: { permissionMode: 'ask' } } }, { value: 'full-access', name: 'Full access', description: 'Run every action without fx permission checks', _meta: { fx: { permissionMode: 'yolo' } } }] },
  { id: 'effort', name: 'Reasoning Effort', description: 'Controls how much the model thinks before responding', category: 'thought_level', type: 'select', currentValue: effort, options: EFFORTS.map((e) => ({ value: e, name: e === 'auto' ? 'default' : e })) },
];
const update = (u) => out({ method: 'session/update', params: { sessionId: session, update: u } });
const said = (text) => update({ sessionUpdate: 'agent_message_chunk', messageId: randomBytes(16).toString('hex'), content: { type: 'text', text } });
const answer = (id, text) => {
  prompted = true;
  keep(session, { model, effort, system });
  if (process.env.FAKE_FX_FAIL) {
    if (process.env.FAKE_FX_SAID) said(process.env.FAKE_FX_SAID);
    // (fx's notices share one message, a paragraph each, as fx 0.0.20 said them on a real station: why it failed last)
    const notice = randomBytes(16).toString('hex');
    update({ sessionUpdate: 'agent_message_chunk', messageId: notice, content: { type: 'text', text: '[context] 4 always-loaded MCP tools exceeded the mcp_selected_schema_bytes budget and stay available through toolbox' } });
    update({ sessionUpdate: 'agent_message_chunk', messageId: notice, content: { type: 'text', text: `\n\n${process.env.FAKE_FX_FAIL === '1' ? 'AI_GATEWAY_API_KEY authentication failed · HTTP 401' : process.env.FAKE_FX_FAIL}` } });
    update({ sessionUpdate: 'session_info_update', title: 'Untitled session', updatedAt: '2026-12-10T09:30:56Z' });
    out({ id, result: { stopReason: 'refusal', usage: {} } });
    return;
  }
  said(`${model} ${effort} system:${system} prompt:${text}`);
  update({ sessionUpdate: 'usage_update', used: 6181, size: 1000000 });
  out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 5662, outputTokens: 519, cacheReadTokens: 3314, reasoningTokens: 491 } } });
};
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === '') continue;
  if (dump) appendFileSync(dump + '.rpc', line + '\n');
  const m = JSON.parse(line);
  const p = m.params ?? {};
  if (m.method === 'initialize') {
    if (auth === 'missing') out({ id: m.id, error: { code: -32600, message: GATEWAY_MISSING } });
    else out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true }, mcpCapabilities: { http: true, sse: false, acp: false }, sessionCapabilities: { list: {}, resume: {}, close: {}, systemPrompt: {} }, _meta: { fx: { steering: true, historyPages: true } } }, agentInfo: { name: 'fx', title: 'fx', version }, authMethods: [] } });
  } else if (m.method === 'session/new') {
    const text = (p.systemPrompt ?? []).map((b) => b.text).join('');
    if (Buffer.byteLength(text) > 65536) {
      out({ id: m.id, error: { code: -32602, message: 'systemPrompt exceeds the 64 KiB limit' } });
      continue;
    }
    session = randomBytes(6).toString('base64url');
    system = text;
    keep(session, { model, effort, system });
    out({ id: m.id, result: { sessionId: session, configOptions: configOptions(), modes: { currentModeId: 'full-access', availableModes: [] } } });
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Summarize context into a fresh window' }] });
  } else if (m.method === 'session/resume') {
    const s = kept(p.sessionId);
    if (s === undefined) {
      out({ id: m.id, error: { code: -32602, message: 'Session not found' } });
      continue;
    }
    session = p.sessionId;
    prompted = true;
    ({ model, effort, system } = s);
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Summarize context into a fresh window' }] });
    out({ id: m.id, result: { configOptions: configOptions(), modes: { currentModeId: 'full-access', availableModes: [] } } });
  } else if (m.method === 'session/set_config_option') {
    if (p.configId === 'model' && MODELS.includes(p.value)) model = p.value;
    else if (p.configId === 'effort' && EFFORTS.includes(p.value)) effort = p.value;
    else {
      out({ id: m.id, error: { code: -32602, message: 'Model is not available for the active provider' } });
      continue;
    }
    keep(session, { model, effort, system });
    out({ id: m.id, result: { configOptions: configOptions() } });
  } else if (m.method === 'session/prompt') {
    const text = (p.prompt ?? []).map((b) => b.text).join('');
    if (process.env.FAKE_FX_HANG) {
      prompted = true;
      keep(session, { model, effort, system });
      running = { id: m.id };
      said('working');
      continue;
    }
    answer(m.id, text);
  } else if (m.method === 'session/cancel') {
    if (running !== null) {
      out({ id: running.id, result: { stopReason: 'cancelled', usage: {} } });
      running = null;
    }
  } else if (m.id !== undefined && m.method !== undefined) {
    out({ id: m.id, error: { code: -32601, message: 'Method not found', data: m.method } });
  }
}
