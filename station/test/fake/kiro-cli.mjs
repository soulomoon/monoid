// ACP fixture shaped as `kiro-cli acp` answers, in the two shapes measured of it:
// - the commands shape (2.25.0, and 3.7.1 given `--trust-all-tools`: the v2 harness): session/new says
//   `models.availableModelIds` and no configOptions; session/set_model answers `{}`, and two `_kiro.dev/metadata`
//   follow, the first listing no levels whatever the model; `_kiro.dev/commands/options` lists the current model's
//   effort levels (the one in use `[active]`; none for a model with no effort, which is this fixture's guess) and
//   `_kiro.dev/commands/execute` sets one, its `command` in the one shape 2.25.0 parses; session/set_config_option is
//   not a method;
// - the config-options shape (FAKE_KIRO_SHAPE=options: 3.7.1's v3 harness): session/new says `configOptions` and no
//   models; the model and the effort are set with session/set_config_option by the option's id (`model`,
//   `effortLevel`), each answered with the options and followed by a `config_option_update`; the effort option is there
//   only while the model has one; `thought_level` given as an id is ignored without an error; session/set_model fails.
// FAKE_KIRO_NO_COMMANDS: its `_kiro.dev/commands/*` are not methods (a version without them). Its arguments are
// written to FAKE_DUMP, its requests to FAKE_DUMP.rpc. Without `acp`: `whoami` and `chat --list-models`.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
const dump = process.env.FAKE_DUMP;
const args = process.argv.slice(2);
const FIVE = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS = [
  { id: 'auto', levels: null },
  { id: 'claude-opus-5.5', levels: FIVE, base: 'medium', support: 'alwaysOn' },
  { id: 'claude-sonnet-5.5', levels: FIVE, base: 'high', support: 'alwaysOn' },
  { id: 'gpt-5.6-sol', levels: ['none', ...FIVE], base: 'high', support: 'unavailable' },
  { id: 'kimi-k3', levels: ['low', 'high', 'max'], base: 'max', support: 'alwaysOn' },
  { id: 'claude-haiku-4.5', levels: null },
];
if (args[0] === 'whoami') {
  process.stdout.write(JSON.stringify({ accountType: 'Pro', email: 'kiro@example.com' }) + '\n');
  process.exit(0);
}
if (args[0] === 'chat' && args.includes('--list-models')) {
  process.stdout.write(JSON.stringify({ models: MODELS.map((m) => ({ model_name: m.id, description: '', model_id: m.id, context_window_tokens: 200000, rate_multiplier: 1, rate_unit: 'Credit' })), default_model: 'auto' }) + '\n');
  process.exit(0);
}
if (args[0] !== 'acp') process.exit(2);
if (dump) appendFileSync(dump, JSON.stringify({ args, home: process.env.HOME ?? null, kiroHome: process.env.KIRO_HOME ?? null, dataDir: process.env.KIRO_DATA_DIR ?? null }) + '\n');
const optioned = process.env.FAKE_KIRO_SHAPE === 'options';
const commands = !process.env.FAKE_KIRO_NO_COMMANDS;
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let session = '';
let model = 'auto';
let effort = null;
const named = (id) => MODELS.find((m) => m.id === id);
const metadata = (levels, current) => out({ method: '_kiro.dev/metadata', params: { sessionId: session, contextUsagePercentage: 3.95, reasoning: { support: levels.length > 0 ? (named(model).support ?? 'alwaysOn') : 'unavailable', ...(current ? { effort: current } : {}), effortLevels: levels } } });
const title = (l) => (l === 'xhigh' ? 'xHigh' : l[0].toUpperCase() + l.slice(1));
const configOptions = () => {
  const m = named(model);
  return [
    { type: 'select', id: 'mode', name: 'Mode', category: 'mode', currentValue: 'vibe', options: [{ value: 'vibe', name: 'Vibe' }, { value: 'spec', name: 'Spec' }] },
    {
      type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: model,
      options: MODELS.map((x) => ({
        value: x.id, name: x.id,
        _meta: { kiro: x.levels === null
          ? { rateMultiplier: 1, rateUnit: 'Credit', hasEffort: false, thinkingToggleable: false }
          : { rateMultiplier: 2, rateUnit: 'Credit', hasEffort: true, effortSchemaPath: 'output_config', effortLevels: x.levels, defaultEffortLevel: x.base, thinkingToggleable: false } },
      })),
    },
    ...(m.levels === null ? [] : [{ type: 'select', id: 'effortLevel', name: 'Effort', category: 'thought_level', currentValue: effort ?? m.base, options: m.levels.map((l) => ({ value: l, name: title(l) })) }]),
    { type: 'select', id: 'autopilot', name: 'Autopilot', category: 'autopilot', currentValue: 'on', options: [{ value: 'on', name: 'On' }, { value: 'off', name: 'Off' }] },
  ];
};
const opened = () => (optioned
  ? { _meta: {}, sessionId: session, modes: { currentModeId: 'vibe', availableModes: [] }, configOptions: configOptions() }
  : { models: { currentModelId: model, availableModelIds: MODELS.map((m) => m.id) }, modes: { currentModeId: 'kiro_default', availableModes: [] }, sessionId: session });
const after = () => {
  out({ method: '_kiro.dev/subagent/list_update', params: { sessionId: session, subagents: [] } });
  out({ method: '_kiro.dev/commands/available', params: { sessionId: session, commands: [{ name: '/effort', deprecated: '/effort is deprecated and will be removed in a future release. Configure effort in /model (settings panel) instead.' }] } });
  if (!optioned) metadata([], null);
};
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === '') continue;
  if (dump) appendFileSync(dump + '.rpc', line + '\n');
  const m = JSON.parse(line);
  const p = m.params ?? {};
  if (m.method === 'initialize') {
    out({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'kiro-cli', version: optioned ? '3.7.1' : '2.25.0' }, agentCapabilities: { loadSession: !optioned, promptCapabilities: { image: false, audio: false, embeddedContext: false }, mcpCapabilities: { http: !optioned, sse: false } } } });
  } else if (m.method === 'session/new' || m.method === 'session/load') {
    session = m.method === 'session/load' ? p.sessionId : randomUUID();
    const result = opened();
    if (m.method === 'session/load') delete result.sessionId;
    out({ id: m.id, result });
    after();
  } else if (m.method === 'session/set_model') {
    if (optioned) {
      out({ id: m.id, error: { code: -32603, message: 'Internal error', data: { details: '[PersistenceClassification] Ext method "session/set_model" has no persistence classification.' } } });
    } else if (named(p.modelId) === undefined) {
      out({ id: m.id, error: { code: -32602, message: 'Invalid params', data: `unknown model ${p.modelId}` } });
    } else {
      model = p.modelId;
      effort = null;
      out({ id: m.id, result: {} });
      metadata([], null);
      metadata(named(model).levels ?? [], null);
    }
  } else if (m.method === 'session/set_config_option') {
    if (!optioned) {
      out({ id: m.id, error: { code: -32601, message: 'Method not found', data: 'session/set_config_option' } });
    } else {
      // (an id it has no option of, `thought_level` among them: nothing changes, and it says so in no way)
      if (p.configId === 'model' && named(p.value) !== undefined) {
        model = p.value;
        effort = null;
      } else if (p.configId === 'effortLevel' && (named(model).levels ?? []).includes(p.value)) effort = p.value;
      out({ id: m.id, result: { configOptions: configOptions() } });
      out({ method: 'session/update', params: { sessionId: session, update: { sessionUpdate: 'config_option_update', configOptions: configOptions() } } });
    }
  } else if (!optioned && commands && m.method === '_kiro.dev/commands/options') {
    if (p.command !== 'effort') out({ id: m.id, error: { code: -32700, message: 'Parse error' } });
    else {
      const x = named(model);
      out({ id: m.id, result: { options: (x.levels ?? []).map((l) => ({ value: l, label: l === (effort ?? x.base) ? `${l}  [active]` : l })), hasMore: false } });
    }
  } else if (!optioned && commands && m.method === '_kiro.dev/commands/execute') {
    const c = p.command;
    const value = c?.args?.value;
    if (c === null || typeof c !== 'object' || c.command !== 'effort' || typeof value !== 'string') out({ id: m.id, error: { code: -32700, message: 'Parse error' } });
    else if (!(named(model).levels ?? []).includes(value)) out({ id: m.id, result: { success: false, message: `Effort ${value} is not available` } });
    else {
      effort = value;
      out({ id: m.id, result: { success: true, message: `Effort set to ${value}` } });
      metadata(named(model).levels, null);
      metadata(named(model).levels, value);
    }
  } else if (m.method === 'session/prompt') {
    out({ method: 'session/update', params: { sessionId: session, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${model} ${effort ?? '-'}` } } } });
    out({ id: m.id, result: { stopReason: 'end_turn' } });
  } else if (m.id !== undefined && m.method !== undefined) {
    out({ id: m.id, error: { code: -32601, message: 'Method not found', data: m.method } });
  }
}
