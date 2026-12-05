// The agents' tools for other stations of the workspace: station_list,
// station_task, station_file (once the Rust's; station_task has since taken `dir` and `back`); what they do is
// Remote.tool. Their descriptions are held short (test/tools-weight.test.ts): the details are in
// src/skills/stillfail-jobs.md.
import type { Remote } from "../jobs/remote.ts";
import type { Json } from "../store/store.ts";
import type { Tool } from "./mcp.ts";

export const STATION_TOOLS: { name: string; description: string; inputSchema: unknown }[] = [
  {
    name: "station_list",
    description:
      "List the stations of this workspace, and this station's sandboxes, with how busy each is and what it has (cores, arch/OS, GPU, CPU busy, load, free memory and disk, what it runs, relay ping), to pick where station_task runs. There are no locks between agents: never wait for, ask for or announce one; start the task and the station queues it when it must. One with mode: \"tasks\" only runs tasks and is its owner's: where it says this chat may not use it (thisChat), ask with station_use. One listed unprotected cannot be called from here and says why: not a bug, tell the person. unanswered is not offline; version_seen is an old copy. Skill stillfail-jobs (Another station) says how to choose.",
    inputSchema: { type: "object", properties: { station: { type: "string", description: "One station, in detail, with whether it accepts tasks and its file limits." } }, additionalProperties: false },
  },
  {
    name: "station_task",
    description:
      "Run a shell task on another station of this workspace, or in a sandbox of this station's (station_list lists both). action run prepares command and name under a key you choose and starts it once, queued there when it must be; you are told here when it ends. To upload inputs first: prepare, station_file, start. After an uncertain answer use the same key again; a new key is new work. On a station it runs as its OS user, unconfined. All tasks of this session there share one directory, removed with anything still running when this chat is archived or deleted, or after 14 days unused: bring back what must last. With dir, each start first syncs that directory to a mirror there and runs the command in it; on syncing: true call again with the same key. action clean deletes a mirror, results not brought back included. Skill stillfail-jobs (Another station) says the rest.",
    inputSchema: {
      type: "object",
      properties: {
        station: { type: "string" },
        key: { type: "string" },
        action: { type: "string", enum: ["run", "prepare", "start", "get", "log", "stop", "release", "list", "mirrors", "clean"], description: "get, log (lines) and stop address the task of key. release, on a task some of whose results could not be saved, frees its mirror for others: keep them with station_file first. list and mirrors need only station; clean also mirror." },
        mirror: { type: "string", description: "Name returned by action mirrors; action clean removes this one mirror." },
        command: { type: "string" },
        name: { type: "string" },
        lines: { type: "integer" },
        dir: { type: "string", description: "An absolute path here, synced before each start (what Git tracks or would add, only what changed)." },
        back: { type: "array", items: { type: "string" }, description: "Paths relative to where the command runs, downloaded when it ends into station-back/<key> here (removed once unchanged for 6 hours: move what you keep)." },
        screen: { type: "boolean", description: "The task has the screen (windows, simulators) from start to end. For one command of it, run that as `stillfail-job screen <command>` instead." },
        small: { type: "boolean", description: "A brief one-CPU offscreen task (not a build, test suite, video or screen work)." },
      },
      required: ["station", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "station_file",
    description:
      "Upload an input before starting a remote task, or download a task artifact to this session. path is relative to this session's directory on that station; local is a path in this session workspace. Files are transferred in chunks, up to 1 GiB each; repeat upload after a disconnect. Downloads never overwrite an existing local file. Post downloaded artifacts using chat_post files.",
    inputSchema: {
      type: "object",
      properties: {
        station: { type: "string" },
        key: { type: "string" },
        direction: { type: "string", enum: ["upload", "download"] },
        path: { type: "string" },
        local: { type: "string" },
      },
      required: ["station", "key", "direction", "path", "local"],
      additionalProperties: false,
    },
  },
  {
    name: "station_rescue",
    description:
      "Call another station's independent stillfail-rescue daemon (stillfail/rescue/1) when its main station/front is down or wedged. Refused for self, rigs, and unprotected peers; mutating ops refused while primary answers describe. See skill stillfail-jobs.",
    inputSchema: {
      type: "object",
      properties: {
        station: { type: "string" },
        action: {
          type: "string",
          enum: ["ping", "diag", "exec", "file_stat", "file_read", "file_write", "rollback_app", "service", "config_patch", "kill_front", "upgrade_rescue"],
        },
        command: { type: "string" },
        cwd: { type: "string" },
        path: { type: "string" },
        offset: { type: "integer" },
        max_bytes: { type: "integer" },
        content: { type: "string" },
        content_base64: { type: "string" },
        mode: { type: "integer" },
        service_action: { type: "string", enum: ["restart", "status"] },
        patch: { type: "object" },
        allow_downgrade: { type: "boolean" },
        timeout_ms: { type: "integer" },
        force: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["station", "action"],
      additionalProperties: false,
    },
  },
];

/// station_task's run: prepare, then start under the same key, each the program's own (the target refuses a key used
/// with other inputs, takes the same inputs again as nothing new, and starts a key once). An answer that the directory
/// is still syncing is given back as it is: the agent runs again with the same key.
async function run(remote: Remote, session: string, args: Record<string, unknown>): Promise<Json> {
  if (args.action !== "run") return await remote.tool("station_task", session, args as Json);
  if (typeof args.key !== "string" || args.key === "") throw new Error("key is required for run");
  if (typeof args.command !== "string" || args.command.trim() === "") throw new Error("command is required for run");
  await remote.tool("station_task", session, { ...args, action: "prepare" } as Json);
  return await remote.tool("station_task", session, { ...args, action: "start" } as Json);
}

export function remoteTools(remote: Remote): Tool[] {
  return STATION_TOOLS.map((t) => ({
    ...t,
    run: async (session, args) => JSON.stringify((t.name === "station_task" ? await run(remote, session, args) : await remote.tool(t.name, session, args as Json)) ?? null, null, 2),
  }));
}
