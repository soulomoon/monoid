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
            "pion/station-host/host_sessions/src/profiles_crud.pion",
            "pion/station-host/host_sessions/src/profiles_pace.pion",
            "pion/station-host/host_sessions/src/profile_jobs.pion",
            "pion/station-host/host_sessions/src/profile_check.pion",
            "pion/station-host/host_sessions/src/profile_quota.pion",
            "pion/station-host/host_sessions/src/profile_quota_agy_kiro.pion",
            "pion/station-host/host_sessions/src/profile_reset.pion",
            "pion/station-host/host_sessions/src/profile_logins.pion",
            "pion/station-host/host_sessions/src/claude_token.pion",
            "pion/station-host/host_sessions/src/claude_oauth.pion",
            "pion/station-host/host_sessions/src/accounts_console.pion",
            "pion/station-host/host_sessions/src/accounts_interactive_flow.pion",
            "pion/station-host/host_sessions/src/accounts_interactive_login.pion",
            "pion/station-host/host_sessions/src/accounts_kimi.pion",
            "pion/station-host/host_sessions/src/colab_service.pion",
            "pion/station-host/host_sessions/src/colab_machines.pion",
            "pion/station-host/host_upkeep/src/accounts_of.pion",
            "pion/station-host/host_upkeep/src/machine_logins.pion",
        ],
        "reason": "Profile CRUD, quota/check/reset-quota/pace/fusion/token/machine-login/Colab/OpenCode-Console/Kimi renewal and interactive logins for claude/codex/grok/console/kimi/copilot/cursor implemented in host_sessions & host_upkeep.",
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
            "pion/station-main/packages/station_drivers/src/agy_kept.pion",
            "pion/station-host/host_upkeep/src/agy_kept_fs.pion",
            "pion/station/packages/sessions_agents/src/",
            "pion/station/packages/parse_claude/src/",
            "pion/station/packages/parse_codex/src/",
            "pion/station/packages/parse_cursor/src/",
            "pion/station/packages/parse_pi/src/",
            "pion/station/packages/parse_mar/src/",
            "pion/station-host/host_sessions/src/mar.pion",
            "pion/station-host/host_sessions/src/mar_setup.pion",
            "pion/station/packages/parse_acp/src/",
            "pion/station/packages/parse_dsh/src/",
            "pion/station-main/packages/station_drivers/src/",
            "pion/station-host/host_sessions/src/acp.pion",
            "pion/station-host/host_sessions/src/acp_runtimes.pion",
            "pion/station-host/host_sessions/src/acp_warm.pion",
            "pion/station-host/host_sessions/src/codex.pion",
            "pion/station-host/host_sessions/src/dsh.pion",
            "pion/station-host/host_sessions/src/pi.pion",
            "pion/station-host/host_sessions/src/cursor.pion",
            "pion/station-host/host_sessions/src/copilot.pion",
            "pion/station-host/host_sessions/src/warm.pion",
            "pion/station-host/host_sessions/src/warm_agents.pion",
            "pion/station-host/host_sessions/src/runner.pion",
            "pion/station-host/host_sessions/src/agent_io.pion",
            "pion/station-host/host_sessions/src/model_servers.pion",
            "pion/station-host/host_sessions/src/runtime_compat.pion",
            "pion/station-host/host_sessions/src/agy_state.pion",
            "pion/station-host/host_sessions/src/sandbox.pion",
            "pion/station-host/host_sessions/src/sandbox_bridge.pion",
            "pion/station-host/host_upkeep/src/machine_logins.pion",
        ],
        "reason": "All 14 runtime drivers, 7 parsers, warm handover, instructions/migrations/repo-rules/rules-folder, AGY PostToolUse/PostInvocation/Stop hooks, no-keychain, model servers, and sandboxes ported in pion/station, station_drivers, host_sessions, and host_upkeep.",
    },
    "api": {
        "counterparts": [
            "pion/station-host/host_http/src/",
            "pion/station-host/host_sessions/src/members.pion",
            "pion/station-host/host_sessions/src/member_reads.pion",
            "pion/station-host/host_main/src/admin_parts.pion",
            "pion/station/packages/reader_serve/src/",
        ],
        "reason": "All 368 HTTP routes dispatched, including live GET /host cpuBusy sampling, relay opening-message fold (hub.openings), Slack channels:join / 429 Retry-After handling, and connect PUT modelEfforts validation.",
    },
    "browser": {
        "counterparts": [
            "pion/station-host/host_connects/src/browser.pion",
            "pion/station-host/host_connects/src/chrome_agent_screens.pion",
            "pion/station-host/host_connects/src/chrome_handover.pion",
            "pion/station-host/host_connects/src/farview_screen.pion",
            "pion/station-host/host_main/src/admin_screens_browser.pion",
            "pion/station-host/host_sessions/src/site_signin.pion",
            "pion/station-host/host_vault/src/ask.pion",
            "pion/station-host/host_vault/src/browser_renewal_sealed.pion",
        ],
        "reason": "Chrome and Farview sessions, screen views, site sign-in save, browser-mode grants, encrypted renewal, and live Chrome handover (including Windows) implemented in host_connects, host_main, host_sessions, and host_vault.",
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
        "reason": "Comma tasks, index keeper, and CMFT v2 (cmft.dispatch, Streamable HTTP & legacy HTTP+SSE session MCP, cmft.usage with counter wait, cmft.draft) implemented in host_connects & host_sessions.",
    },
    "connects": {
        "counterparts": [
            "pion/station-host/host_connects/src/actor.pion",
            "pion/station-host/host_connects/src/channels.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_connects/src/connect_config.pion",
            "pion/station-host/host_sessions/src/connects_door.pion",
            "pion/station-host/host_sessions/src/connects_awaiting_live.pion",
            "pion/station-host/host_sessions/src/connect_chat_event.pion",
            "pion/station-host/host_sessions/src/connect_peer_forward.pion",
            "pion/station-host/host_sessions/src/connect_peer_routing.pion",
            "pion/station-host/host_sessions/src/connect_put.pion",
            "pion/station-host/host_sessions/src/connect_route_intents.pion",
            "pion/station-host/host_sessions/src/connect_route_job.pion",
            "pion/station-host/host_sessions/src/remote_connects.pion",
            "pion/station-host/host_upkeep/src/connect_directory.pion",
            "pion/station-host/host_upkeep/src/connects_awaiting.pion",
            "pion/station-host/host_upkeep/src/connects_move.pion",
        ],
        "reason": "Connects actor, directory, move/takeover/drain, Hub transfer, inbound/outbound peer connect forwarding, modelEfforts validation, and Slack 429 Retry-After handling implemented in host_connects, host_sessions, and host_upkeep.",
    },
    "device": {
        "counterparts": [
            "pion/station-host/host_mesh/src/presence_tools.pion",
            "pion/station-host/host_mesh/src/presence_tools_exec.pion",
            "pion/station-host/host_mesh/src/presence_tools_fs.pion",
            "pion/station-host/host_mesh/src/presence_tools_session.pion",
        ],
        "reason": "Presence-socket device local tools (process.*, exec, fs.{read,write,list,stat}, runtime.probe, session.{start,say}) implemented in host_mesh.",
    },
    "devices": {
        "counterparts": [
            "pion/station-host/host_devices/src/actor.pion",
            "pion/station-host/host_devices/src/device_tunnel.pion",
            "pion/station-host/host_devices/src/mcp_handlers.pion",
            "pion/station-host/host_devices/src/airplay_http.pion",
            "pion/station-host/host_devices/src/android_tv_http.pion",
            "pion/station-host/host_devices/src/rig_device_stream.pion",
        ],
        "reason": "Whole-station and task-only rig AirPlay and Android TV pairing, device_control, local bridge requests, and device tunnels implemented in host_devices & station_rig.",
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
            "pion/station-host/host_sessions/src/feedback.pion",
            "pion/station-host/host_sessions/src/member_report.pion",
        ],
        "reason": "feedback_send / feedback_reply MCP tools and POST /threads/:id/report implemented in host_sessions.",
    },
    "feishu": {
        "counterparts": [
            "pion/station-host/host_connects/src/feishu_frame.pion",
            "pion/station-host/host_connects/src/feishu_seen.pion",
            "pion/station-host/host_connects/src/feishu_worker.pion",
            "pion/station-host/host_connects/src/net_api.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Feishu frame/WS/API & feishu_api MCP tool implemented in host_connects & host_sessions.",
    },
    "git-identity": {
        "counterparts": [
            "pion/station-host/host_sessions/src/git_identities.pion",
        ],
        "reason": "Per-member git commit identity routes and GIT_CONFIG_* env injection implemented in host_sessions.",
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
            "pion/station-host/host_connects/src/helper.pion",
            "pion/station-host/host_connects/src/helper_files.pion",
            "pion/station-host/host_connects/src/helper_grants.pion",
            "pion/station-host/host_connects/src/helper_permission_watch.pion",
            "pion/station-host/host_connects/src/drive_helper.pion",
        ],
        "reason": "DesktopHelper socket RPC, HelperFiles protected-folder routing, HelperApp bundle install, HelperGrants caching/backoff, and permission watch implemented in host_connects.",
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
            "pion/station-host/host_sessions/src/link_preview.pion",
            "pion/station-host/host_sessions/src/link_page.pion",
            "pion/station-host/host_sessions/src/link_fetch.pion",
        ],
        "reason": "GET /link-preview web page fetch, oEmbed, and GitHub Actions run preview implemented in host_sessions.",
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
            "pion/station-host/host_sessions/src/releases_catalog.pion",
            "pion/station-host/host_sessions/src/model_servers.pion",
            "pion/station-host/host_sessions/src/model_server_runner.pion",
            "pion/station-host/host_sessions/src/model_server_manager.pion",
            "pion/station-host/host_sessions/src/model_server_hub.pion",
            "pion/station-host/host_sessions/src/model_server_sessions.pion",
        ],
        "reason": "ModelCatalog ETag persistence/revalidation (releases_catalog.pion) and full managed local model-server process manager & Portato/local routing (model_servers.pion, model_server_runner.pion, model_server_manager.pion, model_server_hub.pion, model_server_sessions.pion) implemented in host_sessions.",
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
            "pion/station-host/host_upkeep/src/",
        ],
        "reason": "Config, i18n, paths, restart, health, telemetry, OTLP log export (log_export.pion/log_export_worker.pion), upkeep-state, launcher-events, repo-branches, and self-memory covered (heap.ts/cpu-profile.ts are node_only_bootstrap).",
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
            "pion/station-host/host_sessions/src/projects_info.pion",
            "pion/station-host/host_sessions/src/projects_jsonl.pion",
            "pion/station-host/host_sessions/src/projects_routes.pion",
            "pion/station-host/host_sessions/src/projects_rename.pion",
            "pion/station-host/host_sessions/src/projects_rename_store.pion",
            "pion/station-host/host_sessions/src/project_manage.pion",
        ],
        "reason": "PROJECTS.jsonl info/watermarks, /projects/* and classification/proposal routes, rename/merge fan-out, and project_manage MCP tool implemented in host_sessions.",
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
            "pion/station-main/packages/station_cloud/src/rescue_trust.pion",
            "pion/station-main/packages/station_cloud/src/rescue_wire.pion",
            "pion/station-main/packages/station_tools/src/schemas.pion",
            "pion/station-host/host_mesh/src/presence.pion",
            "pion/station-host/host_mesh/src/rescue_plane.pion",
            "pion/station-host/host_mesh/src/rescue_dial.pion",
            "pion/station-host/host_mesh/src/relay_token.pion",
            "pion/station-host/host_sessions/src/rescue_tool.pion",
        ],
        "reason": "Rescue wire framing, v1/v2 binding sign/verify, direct-dial validation, trust snapshot with clean-stop flush, peers cache, relay-token handoff, stillfail/rescue/1 dials, and station_rescue MCP tool ported in station_cloud, station_tools, host_mesh, and host_sessions.",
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
            "pion/station-host/host_connects/src/simulator_case_render.pion",
            "pion/station-host/host_connects/src/simulator_pixels.pion",
            "pion/station-host/host_connects/src/android_screens.pion",
            "pion/station-host/host_connects/src/simulator_recording.pion",
            "pion/station-host/host_connects/src/desktop_frames.pion",
            "pion/station-host/host_connects/src/desktop_win_frames.pion",
            "pion/station-host/host_connects/src/linux_mic.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Native desktop and simulator capture/chrome/input, desktop audio, Linux mic, clipboard, Android screen sources, simulator logs/recording, browser shares, and view events implemented in host_main, host_connects, and host_sessions.",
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
            "pion/station-host/host_upkeep/src/share_pool.pion",
            "pion/station-host/host_main/src/memory.pion",
        ],
        "reason": "Profile sharing, lending, taking, an account pool's leases across workspaces (its pool side; a consumer's said unsupported), and memory/skill sync implemented in host_upkeep & host_main.",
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
            "pion/station-host/host_upkeep/src/managed_mcp.pion",
            "pion/station-host/host_upkeep/src/mcp_client.pion",
            "pion/station-host/host_upkeep/src/mcp_sse.pion",
        ],
        "reason": "All 60 MCP tools and managed MCP client transports (stdio, Streamable HTTP, and legacy HTTP+SSE) implemented and dispatched in station_tools, host_sessions, and host_upkeep.",
    },
    "updates": {
        "counterparts": [
            "pion/station-host/host_upkeep/src/updates_door.pion",
            "pion/station-host/host_upkeep/src/own_node_path.pion",
            "pion/station-host/host_main/src/update_cli.pion",
            "pion/station-host/host_main/src/updates.pion",
            "pion/station-host/host_main/src/updates_asks.pion",
            "pion/station-host/host_main/src/updates_own_node.pion",
            "pion/station-host/host_main/src/updates_run.pion",
            "pion/station-host/host_main/src/updates_runtimes.pion",
            "pion/station-host/host_main/src/updates_station.pion",
            "pion/station-host/host_sessions/src/member_updates.pion",
            "pion/station-main/packages/station_cli/src/update.pion",
            "pion/station-main/packages/station_drivers/src/runtime_updates.pion",
        ],
        "reason": "Update CLI, /updates/* member/admin routes, feed/delta/rollback, holds, replace, agy download progress, codex repair, and station-owned Node fallback (updates_own_node.pion) implemented in host_main, host_upkeep, host_sessions, station_cli, and station_drivers.",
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
    "weixin": {
        "counterparts": [
            "pion/station-main/packages/station_connects/src/weixin.pion",
            "pion/station-main/packages/station_connects/src/weixin_crypto.pion",
            "pion/station-host/host_connects/src/weixin_live.pion",
            "pion/station-host/host_connects/src/weixin_media.pion",
            "pion/station-host/host_sessions/src/connects_weixin.pion",
            "pion/station-host/host_sessions/src/weixin_apps.pion",
        ],
        "reason": "Personal Weixin iLink protocol, AES-128-ECB media crypto, QR registration, and live connector implemented in station_connects, host_connects, and host_sessions.",
    },
    "telegram": {
        "counterparts": [
            "pion/station-main/packages/station_connects/src/telegram.pion",
            "pion/station-host/host_connects/src/telegram_api.pion",
            "pion/station-host/host_connects/src/telegram_live.pion",
            "pion/station-host/host_connects/src/telegram_send.pion",
            "pion/station-host/host_connects/src/telegram_state.pion",
            "pion/station-host/host_connects/src/telegram_names.pion",
            "pion/station-host/host_sessions/src/connects_telegram.pion",
            "pion/station-host/host_sessions/src/connects_telegram_out.pion",
            "pion/station-host/host_sessions/src/telegram_pairing.pion",
        ],
        "reason": "Telegram bot connects: Bot API long poll and send, offset and pairing state, names book, pairing codes and routes implemented in station_connects, host_connects, and host_sessions.",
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
