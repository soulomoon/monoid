import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function installFixtureClaude(fakeBin) {
  await mkdir(fakeBin);
  await writeFile(join(fakeBin, "claude"), String.raw`#!/bin/sh
sid=""
cfg=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
url=$(printf '%s' "$cfg" | sed -n 's/.*"stillfail":{[^}]*"url":"\([^"]*\)".*/\1/p')
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\n' "$line" >> .fixture-prompts.jsonl
  case "$line" in
    *'Hold this turn'*) cat .hold-notices >/dev/null ;;
    # Steered mid-turn input is absorbed into the active turn (like real Claude Code),
    # never emitting a second chat_state/result pair that races with the next turn.
    *'Mark the parent as already steered'*) continue ;;
  esac
  printf '%s\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  curl -sS --max-time 8 "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"chat_state","arguments":{"kind":"all_done","done":"verified by the child"}}}' >/dev/null
  printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"done"}'
done
`, { mode: 0o755 });
}

export async function readFixturePrompts(workspace) {
  const log = await readFile(join(workspace, ".fixture-prompts.jsonl"), "utf8");
  return log.trim().split("\n").map((line) => JSON.parse(line).message.content.map((part) => part.text).join("\n"));
}
