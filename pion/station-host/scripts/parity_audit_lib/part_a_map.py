"""Part A map: which Pion packages and files carry each `station/src/<dir>`.

Each entry names its counterparts (every one checked to exist; a missing one is reported and keeps the module from
`covered`) and, where a gap is known that Parts C to F cannot see, a `cap` with why. A cap can only lower a status: what
a module is comes from its counterparts existing and from Parts C, D, E and F finding nothing missing, stubbed or
ignored in it."""

from __future__ import annotations

from typing import Any

SUBDIR_PION_MAP: dict[str, dict[str, Any]] = {
    "accounts": {
        "counterparts": [
            "pion/station-host/host_sessions/src/profiles_member.pion",
            "pion/station-host/host_sessions/src/profile_jobs.pion",
            "pion/station-host/host_sessions/src/claude_token.pion",
            "pion/station-host/host_upkeep/src/accounts_of.pion",
            "pion/station-host/host_upkeep/src/machine_logins.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Core profile/token/machine-login flows exist in host_sessions & host_upkeep, but fusion/pace/auto-decisions/skill-share/reset-quota routes are missing or 501.",
    },
    "adb": {
        "counterparts": [
            "pion/station-host/host_devices/src/adb.pion",
            "pion/station-host/host_devices/src/phone_adb_auth.pion",
            "pion/station-host/host_devices/src/phone_adb_proto.pion",
            "pion/station-host/host_devices/src/phone_control.pion",
            "pion/station-host/host_devices/src/phone_send.pion",
        ],
        "reason": "Phone ADB auth/proto/tunnel/revokes/MCP tools implemented in host_devices.",
    },
    "agenthome": {
        "counterparts": [
            "pion/station-host/host_sessions/src/agent_transcripts.pion",
        ],
        "reason": "Profile home & transcript symlinks handled in host_sessions & host_upkeep.",
    },
    "agents": {
        "counterparts": [
            "pion/station/packages/sessions_agents/src/",
            "pion/station/packages/parse_claude/src/",
            "pion/station/packages/parse_codex/src/",
            "pion/station/packages/parse_cursor/src/",
            "pion/station/packages/parse_pi/src/",
            "pion/station/packages/parse_acp/src/",
            "pion/station/packages/parse_dsh/src/",
            "pion/station-host/host_sessions/src/acp.pion",
            "pion/station-host/host_sessions/src/warm_agents.pion",
            "pion/station-host/host_sessions/src/sandbox.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "All 6 runtime parsers & warm/ACP/sandbox drivers ported; some helper/bug-report/model-probe edges remain partial.",
    },
    "api": {
        "counterparts": [
            "pion/station-host/host_http/src/",
            "pion/station-host/host_sessions/src/members.pion",
            "pion/station-host/host_sessions/src/member_reads.pion",
            "pion/station-host/host_main/src/admin_parts.pion",
            "pion/station/packages/reader_serve/src/",
        ],
        "cap": "partial_or_stub",
        "reason": "Core member reads/events/batch/marks/uploads/drive/vault covered; many admin-api & route modules (board, presets, stars, projects, network, context, diagnostics, progress, mcp-servers, feedback, updates) missing or stubbed.",
    },
    "browser": {
        "counterparts": [
            "pion/station-host/host_connects/src/browser.pion",
            "pion/station-host/host_connects/src/chrome_agent_screens.pion",
            "pion/station-host/host_connects/src/farview_screen.pion",
            "pion/station-host/host_main/src/admin_screens_browser.pion",
            "pion/station-host/host_sessions/src/site_signin.pion",
            "pion/station-host/host_vault/src/ask.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Chrome and Farview sessions, browser screens and site sign-ins with vault save run. Browser-mode vault grant use, expiry and revocation remain open.",
    },
    "cloud": {
        "counterparts": [
            "pion/station-host/host_mesh/src/cloud_entry.pion",
            "pion/station-host/host_mesh/src/lock_crypto.pion",
            "pion/station-host/host_mesh/src/lock_state.pion",
            "pion/station-host/host_mesh/src/member_lock.pion",
        ],
        "reason": "Cloud enrollment, CAS lock verification, personal/workspace locks, and cloud_entry race ported in host_mesh.",
    },
    "comma": {
        "counterparts": [
            "pion/station-host/host_connects/src/comma_tasks.pion",
            "pion/station-host/host_connects/src/comma_worker.pion",
            "pion/station-host/host_sessions/src/comma_indexes.pion",
            "pion/station-host/host_sessions/src/cmft_dispatch.pion",
            "pion/station-host/host_sessions/src/cmft_mcp.pion",
            "pion/station-host/host_sessions/src/cmft_turns.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Comma tasks, the index keeper and CMFT v2 (cmft.dispatch, session MCP over Streamable HTTP, cmft.usage/draft) exist, but a session MCP server of the legacy SSE transport is refused (cmft_mcp.pion), and a turn's usage is read without waiting for the usage counter (cmft_turns.pion).",
    },
    "connects": {
        "counterparts": [
            "pion/station-host/host_connects/src/actor.pion",
            "pion/station-host/host_connects/src/channels.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_connects/src/connect_config.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Connects actor & channels live in host_connects; remote connects & connect move/reconnect admin routes are partial.",
    },
    "device": {
        "counterparts": [
        ],
        "reason": "station/src/device/tools.ts (local device fs/runtime.probe/session.start bridge) has no direct counterpart in pion/station-host.",
    },
    "devices": {
        "counterparts": [
            "pion/station-host/host_devices/src/actor.pion",
            "pion/station-host/host_devices/src/device_tunnel.pion",
            "pion/station-host/host_devices/src/mcp_handlers.pion",
            "pion/station-host/host_devices/src/airplay_http.pion",
            "pion/station-host/host_devices/src/android_tv_http.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Whole-station AirPlay and Android TV pair and accept device_control and local bridge requests. Task-only rig AirPlay and Android TV remain open.",
    },
    "drive": {
        "counterparts": [
            "pion/station-host/host_connects/src/drive.pion",
            "pion/station-host/host_connects/src/drive_http.pion",
            "pion/station-host/host_connects/src/drive_http_ops.pion",
            "pion/station-host/host_connects/src/drive_view.pion",
            "pion/station-host/host_connects/src/drive_zip.pion",
        ],
        "reason": "Drive roots/list/stat/read/upload/mkdir/rename/remove/zip/stage/grant covered in host_connects (cross-station transfers intentionally 501).",
    },
    "elevation": {
        "counterparts": [
            "pion/station-host/host_upkeep/src/elevation.pion",
            "pion/station-host/host_sessions/src/member_ops.pion",
        ],
        "reason": "Windows administrator elevation state machine, PowerShell scripts, overview.elevation, and PUT /elevation route.",
    },
    "feedback": {
        "counterparts": [
        ],
        "reason": "feedback_send / feedback_reply tools and feedback module are not wired in pion/station-host (schemas only in station_tools).",
    },
    "feishu": {
        "counterparts": [
            "pion/station-host/host_connects/src/feishu_frame.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_connects/src/net_api.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Feishu frame/WS/API & feishu_api MCP tool implemented in host_connects & host_sessions.",
    },
    "git-identity": {
        "counterparts": [
        ],
        "reason": "No /git-identities route or git_identity MCP handler in pion/station-host.",
    },
    "group": {
        "counterparts": [
            "pion/station-host/host_connects/src/group_comma.pion",
            "pion/station-host/host_connects/src/group_io.pion",
            "pion/station-host/host_connects/src/group_link.pion",
            "pion/station-host/host_connects/src/group_state.pion",
            "pion/station-host/host_connects/src/group_worker.pion",
        ],
        "reason": "Group IM connect worker, proto, link, and state ported in host_connects.",
    },
    "helper": {
        "counterparts": [
            "pion/station-host/host_devices/src/",
            "pion/station-host/host_main/src/",
        ],
        "cap": "partial_or_stub",
        "reason": "Helper grants/files partly represented via host_devices/host_sessions permissions, no full HelperApp parity.",
    },
    "jobs": {
        "counterparts": [
            "pion/station-main/packages/station_jobs/src/",
            "pion/station/packages/sessions_jobs_live/src/",
            "pion/station/packages/sessions_remote/src/",
            "pion/station-host/host_sessions/src/jobs.pion",
            "pion/station-host/host_sessions/src/remote.pion",
        ],
        "reason": "JobManager, remote tasks, dirsync, and preview ported in station_jobs, sessions_jobs_live, sessions_remote, and host_sessions.",
    },
    "links": {
        "counterparts": [
        ],
        "reason": "actions-run / link preview modules not implemented in pion/station-host.",
    },
    "logins": {
        "counterparts": [
            "pion/station-host/host_sessions/src/logins.pion",
            "pion/station-host/host_sessions/src/profile_logins.pion",
        ],
        "reason": "CLI logins & admin profile logins implemented in host_sessions.",
    },
    "mesh": {
        "counterparts": [
            "pion/station-host/host_mesh/src/",
            "pion/station/packages/front/src/",
            "pion/station/packages/front_wire/src/",
        ],
        "reason": "Iroh mesh front, peer RPC, member door, hub link, lock sync, ways, and other workspaces' admission implemented in host_mesh & front.",
    },
    "models": {
        "counterparts": [
        ],
        "reason": "Local model server discovery (Ollama/llama.cpp/LM Studio/Portato) not implemented in pion/station-host.",
    },
    "move": {
        "counterparts": [
            "pion/station-host/host_sessions/src/move.pion",
            "pion/station-host/host_sessions/src/move_station.pion",
            "pion/station-host/host_upkeep/src/handover_out.pion",
            "pion/station-host/host_upkeep/src/connects_move.pion",
        ],
        "reason": "Chat move & whole-station move/handover implemented in host_sessions & host_upkeep (POST /retire intentionally off).",
    },
    "ops": {
        "counterparts": [
            "pion/station-main/packages/station_ops/src/",
            "pion/station-host/host_main/src/",
            "pion/station-host/host_runtime/src/",
        ],
        "cap": "partial_or_stub",
        "reason": "Config, i18n, paths, restart, health covered; heap.ts/cpu-profile.ts are V8-only (node_only_bootstrap).",
    },
    "passwords": {
        "counterparts": [
            "pion/station-host/host_passwords/src/",
            "pion/station-host/host_vault/src/password_exec.pion",
        ],
        "reason": "Password manager service, routes, and MCP tools implemented in host_passwords & host_vault.",
    },
    "platform": {
        "counterparts": [
            "pion/station-main/packages/station_sys/src/",
            "pion/station-host/host_native/",
            "pion/station-host/host_runtime/",
        ],
        "reason": "OS/process/fs/signal/net platform abstractions implemented in station_sys, host_native, and host_runtime.",
    },
    "projects": {
        "counterparts": [
        ],
        "reason": "project_manage MCP tool & /projects* routes not implemented in pion/station-host.",
    },
    "read": {
        "counterparts": [
            "pion/station/packages/reader_data/src/",
            "pion/station/packages/reader_serve/src/",
            "pion/station/packages/readops_core/src/",
            "pion/station/packages/readops_chats/src/",
            "pion/station/packages/readops_local/src/",
            "pion/station/packages/readops_views/src/",
            "pion/station/packages/readops_usage/src/",
            "pion/station/packages/builders_core/src/",
            "pion/station/packages/builders_index/src/",
            "pion/station/packages/builders_legacy/src/",
            "pion/station/packages/builders_recent/src/",
            "pion/station/packages/builders_requested/src/",
            "pion/station/packages/builders_stateful/src/",
        ],
        "reason": "All readers, readops, and builders are implemented in pure Pion in pion/station (mb-reader.ts/pool.ts are Node wrappers).",
    },
    "replica": {
        "counterparts": [
            "pion/station/packages/builders_replica/src/",
            "pion/station-host/host_upkeep/src/copies.pion",
            "pion/station-host/host_upkeep/src/copies_serve.pion",
            "pion/station-host/host_upkeep/src/copies_s3.pion",
            "pion/station-host/host_main/src/take_back.pion",
        ],
        "reason": "Replica export, restore, carry, S3 backup, and peer copies implemented in builders_replica, host_upkeep, and host_main.",
    },
    "rescue": {
        "counterparts": [
            "pion/station-main/packages/station_tools/src/schemas.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "station_rescue schema exists in station_tools, but rescue client/trust/MCP dispatch missing in host_sessions.",
    },
    "resources": {
        "counterparts": [
            "pion/station-host/host_upkeep/src/process_watch.pion",
            "pion/station-host/host_main/src/admin_ops.pion",
        ],
        "reason": "Process watch & /parts/route/resources implemented in host_upkeep & host_main.",
    },
    "rig": {
        "counterparts": [
            "pion/station-main/packages/station_rig/src/",
            "pion/station-host/host_devices/src/rig.pion",
            "pion/station-host/host_devices/src/rig_auth.pion",
            "pion/station-host/host_main/src/rig.pion",
        ],
        "reason": "Rig mode, signed grants, and tunnel endpoints implemented in station_rig, host_devices, and host_main.",
    },
    "rigs": {
        "counterparts": [
            "pion/station-host/host_devices/src/rig_handlers.pion",
            "pion/station-host/host_devices/src/rig_peer_rpc.pion",
            "pion/station-host/host_sessions/src/member_rigs.pion",
        ],
        "reason": "Rig management, member routes, peer RPCs, and station_use tool implemented.",
    },
    "screens": {
        "counterparts": [
            "pion/station-host/host_main/src/admin_screens_browser.pion",
            "pion/station-host/host_connects/src/simulator_screens.pion",
            "pion/station-host/host_connects/src/desktop_frames.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Native desktop and iOS simulator capture and input, browser shares and screen view events run. Simulator recording and logs, Android screen sources and desktop audio and clipboard remain open.",
    },
    "search": {
        "counterparts": [
            "pion/station/packages/builders_search/src/",
            "pion/station/packages/memory/src/",
            "pion/station-host/host_upkeep/src/search.pion",
            "pion/station-host/host_sessions/src/mcp.pion",
        ],
        "reason": "Full-text search, execution history search, and skill_read implemented in builders_search, host_upkeep, and host_sessions.",
    },
    "secret-run": {
        "counterparts": [
            "pion/station-host/host_vault/src/run_command.pion",
            "pion/station-host/host_vault/src/run_socket.pion",
            "pion/station-host/host_vault/src/proxy.pion",
            "pion/station-host/host_vault/src/ssh.pion",
        ],
        "reason": "Secret-run proxy, socket, SSH agent, and command execution implemented in host_vault.",
    },
    "sessions": {
        "counterparts": [
            "pion/station/packages/sessions_core/src/",
            "pion/station/packages/sessions_actors/src/",
            "pion/station/packages/reader_sessions/src/",
            "pion/station-host/host_sessions/src/",
        ],
        "reason": "SessionsApp, actors, turn lifecycle, handover, waiting timers, and MCP server implemented in pion/station & host_sessions.",
    },
    "share": {
        "counterparts": [
            "pion/station-host/host_upkeep/src/share.pion",
            "pion/station-host/host_upkeep/src/share_lend.pion",
            "pion/station-host/host_upkeep/src/share_move.pion",
            "pion/station-host/host_upkeep/src/share_take.pion",
            "pion/station-host/host_main/src/memory.pion",
        ],
        "reason": "Profile sharing, lending, taking, and memory/skill sync implemented in host_upkeep & host_main.",
    },
    "slack": {
        "counterparts": [
            "pion/station-host/host_connects/src/net_api.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_sessions/src/slack_cards.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Slack Socket Mode, Block Kit cards, and slack_api MCP tool implemented in host_connects & host_sessions.",
    },
    "store": {
        "counterparts": [
            "pion/station-main/packages/station_store/src/",
            "pion/station/packages/sql_db/src/",
            "pion/station/packages/sqlite_ffi/src/",
        ],
        "reason": "SQLite schema, migrations, transactions, and read/write helpers ported in station_store & sql_db.",
    },
    "terminals": {
        "counterparts": [
            "pion/station-host/host_connects/src/terminals.pion",
            "pion/station-host/host_connects/src/terminal_hub.pion",
            "pion/station-host/host_connects/src/terminal_runner.pion",
            "pion/station-host/host_sessions/src/members.pion",
        ],
        "reason": "PTY terminal hub, runner, and member routes/duplex implemented in host_connects & host_sessions.",
    },
    "tools": {
        "counterparts": [
            "pion/station-main/packages/station_tools/src/",
            "pion/station-host/host_sessions/src/mcp.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Core chat/job/remote/vault/search/connects MCP tools implemented, but several tools (feedback, project_manage, mcp_servers, relays dispatch, station_retire, station_rescue, session_usage) are missing or unexposed.",
    },
    "updates": {
        "counterparts": [
            "pion/station-host/host_upkeep/src/",
            "pion/station-host/host_main/src/update_cli.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Update CLI & check/feed exist in host_upkeep & host_main, but /updates/* member/admin routes are partial.",
    },
    "usage": {
        "counterparts": [
            "pion/station/packages/builders_usage/src/",
            "pion/station/packages/readops_usage/src/",
        ],
        "reason": "Usage counter & outflow/usage readops implemented in pion/station.",
    },
    "vault": {
        "counterparts": [
            "pion/station-host/host_vault/src/",
            "pion/station-main/packages/station_vault/src/",
        ],
        "reason": "Vault store, locked/plain, grants, member routes, restore, and secret_* tools implemented in host_vault & station_vault.",
    },
    "xshare": {
        "counterparts": [
            "pion/station-host/host_sessions/src/xshare.pion",
            "pion/station-host/host_sessions/src/xshare_reconcile.pion",
            "pion/station-host/host_sessions/src/xshare_serve.pion",
            "pion/station-host/host_sessions/src/xshare_pages.pion",
            "pion/station-host/host_sessions/src/xshare_state.pion",
            "pion/station-host/host_mesh/src/outside.pion",
            "pion/station-main/packages/station_store/src/chat_shares.pion",
        ],
        "reason": "Chats shared across workspaces: host_sessions' XShares (state.json, reconcile, xshare.* and outside session.*), host_mesh's outside admission, station_store's chat_shares.",
    },
}

NODE_ONLY_FILES: dict[str, str] = {
    "station/src/services.ts": "Effect Layer composition root (Node-only DI wiring).",
    "station/src/ops/heap.ts": "V8 heap snapshot/profiling (Node-only).",
    "station/src/ops/cpu-profile.ts": "V8 CPU profiler (Node-only).",
    "station/src/read/mb-reader.ts": "Node-side spawner for stillfail-pion reader/builder subprocesses.",
    "station/src/read/pool.ts": "Node-side worker pool wrapper around stillfail-pion.",
    "station/src/read/readers.ts": "Node-side reader interface.",
    "station/src/sessions/packed-mb.ts": "Node-side wrapper for stillfail-pion --builder packed.",
    "station/src/sessions/footprint.ts": "Node-side wrapper for stillfail-pion --builder footprint.",
    "station/src/sessions/conversation-backfill.ts": "Node-side wrapper for stillfail-pion --builder conversation-backfill.",
    "station/src/sessions/post-block-builder.ts": "Node-side wrapper for stillfail-pion --builder post-blocks.",
    "station/src/sessions/sandbox-name-builder.ts": "Node-side wrapper for stillfail-pion --builder sandbox-names.",
    "station/src/sessions/session-count-builder.ts": "Node-side wrapper for stillfail-pion --builder session-counts.",
    "station/src/sessions/session-directory-builder.ts": "Node-side wrapper for stillfail-pion --builder session-directory.",
    "station/src/sessions/workspace-activity-builder.ts": "Node-side wrapper for stillfail-pion --builder workspace-activity.",
    "station/src/sessions/live-locator.ts": "Node-side wrapper for stillfail-pion --builder live-locator.",
    "station/src/sessions/live-location-protocol.ts": "Node-side protocol glue for live-locator.",
    "station/src/jobs/admit.ts": "Node-side wrapper for pion/station admit package.",
    "station/src/jobs/process-jobs-builder.ts": "Node-side wrapper for stillfail-pion --builder session-up-jobs.",
}
