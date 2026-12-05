# Station 11-Runtime Golden Corpus (G2 Oracle)

100% synthetic, deterministic JSONL golden corpus for cross-checking Node (`station/src/`, `station/test/reference/`) and Pion (`pion/station/packages/parse_*`, `pion/station/packages/sessions_*`) runtime parsers, actor steer/unread/chat_post semantics, and `dirsync` invariants.

## Sanitization Policy

- **Zero real data**: no real employee emails, real accounts, real session IDs, real workspace IDs, or real tokens.
- Use only synthetic identifiers such as `lin@example.com`, `alex@example.com`, `test-ws-01`, `s-test-01`, `tok_synthetic_01`, and `https://api.example.invalid/v1`.
- `station/test/golden-corpus.test.ts` runs an automated sanitization scanner over `station/test/golden-corpus.test.ts`, every file in `station/test/golden-corpus/`, and `station/side/pion-scale-gate.test.ts` on every test run.

## Normalization Rules

When comparing actual parser/actor output against expected golden events:

1. **Allowed normalizations** (via `normalizeEvents` in `schema.ts`):
   - Adjacent `live` `delta` events for the same `(id, field)` with no `tokens` field may be coalesced into one delta (matching `DELTAS_MS` batching in `sessions_agents`).
   - Ephemeral runtime timestamps (`startedAt`, `ts`, `at`) and synthetic turn/request IDs (`turn`, `requestId`) may be normalized to canonical placeholders when marked volatile.
2. **Strict assertions** (never relaxed):
   - Exact causal ordering of `turnStarted`, `live` step `start`/`end`/`phase`/`plan`, `toolsLost`, `compacted`, `kept`, and `turnEnded`.
   - Exact `TurnOutcome` (`completed` / `aborted` / `failed` + exact `FailureReason`).
   - Exact `steer` -> `unread` -> held `chat_post` -> `unread` cleared -> released `chat_post` sequence.

## Running

```bash
node --test station/test/golden-corpus.test.ts
```

Or with the live `pion/station` (`stillfail-pion --sessions`) authoritative parsers:

```bash
STILLFAIL_READER_SESSIONS=pion node scripts/native.ts run runner pion-reader -- node --test station/test/golden-corpus.test.ts
```
