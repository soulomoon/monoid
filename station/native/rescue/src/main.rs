//! `stillfail-rescue`: minimal failure-domain-isolated remote-execution rescue daemon.
//!
//! Commands:
//! - `stillfail-rescue run [--data DIR]`
//! - `stillfail-rescue id [--data DIR]`
//! - `stillfail-rescue --version`
//! - `stillfail-rescue --self-check`

// A GUI program on Windows: started at logon by a scheduled task it opens no console window (`winlog.rs`).
#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

mod audit;
mod direct;
mod identity;
mod lifecycle;
mod mesh;
mod ops;
mod proto;
mod spawn_gate;
mod trust;
mod winlog;

use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::watch;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn default_data_dir() -> PathBuf {
    if let Ok(v) = std::env::var("STILLFAIL_DATA") {
        if !v.is_empty() {
            return PathBuf::from(v);
        }
    }
    let home = std::env::var_os("HOME");
    #[cfg(windows)]
    let home = home.or_else(|| std::env::var_os("USERPROFILE"));
    home.map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".stillfail")
}

fn parse_cli(args: &[String]) -> (Option<&str>, PathBuf) {
    let mut cmd: Option<&str> = None;
    let mut data: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--data" {
            if let Some(v) = args.get(i + 1) {
                data = Some(PathBuf::from(v));
                i += 2;
                continue;
            }
        } else if let Some(rest) = a.strip_prefix("--data=") {
            data = Some(PathBuf::from(rest));
            i += 1;
            continue;
        } else if cmd.is_none() {
            cmd = Some(a);
        }
        i += 1;
    }
    (cmd, data.unwrap_or_else(default_data_dir))
}

fn print_usage() {
    eprintln!(
        "usage:\n  stillfail-rescue run [--data DIR]\n  stillfail-rescue id [--data DIR]\n  stillfail-rescue --version\n  stillfail-rescue --self-check"
    );
}

fn main() {
    // Disable THP for this leaf daemon on Linux (never spawns long-lived user workloads
    // other than bounded rescue execs; keeps RSS minimal on THP=[always] hosts).
    mesh::linux_disable_thp();

    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd_opt, data) = parse_cli(&args);
    let Some(cmd) = cmd_opt else {
        print_usage();
        std::process::exit(2);
    };
    if cmd == "run" {
        winlog::log_to_file_if_detached(&data);
    }

    match cmd {
        "--version" | "-V" => {
            println!("stillfail-rescue {VERSION} (alpn=stillfail/rescue/1)");
            return;
        }
        "--self-check" => {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build();
            match rt {
                Ok(_) => {
                    println!("ok");
                    return;
                }
                Err(e) => {
                    eprintln!("self-check failed: {e}");
                    std::process::exit(1);
                }
            }
        }
        "id" => {
            match identity::load_or_create_identity(&data) {
                Ok((_, id)) => {
                    println!("{id}");
                    return;
                }
                Err(e) => {
                    eprintln!("stillfail-rescue id failed: {e}");
                    std::process::exit(1);
                }
            }
        }
        "run" => {
            let lock_res = if std::env::var_os("STILLFAIL_RESCUE_HANDOVER").is_some() {
                identity::acquire_lock_with_wait(&data, std::time::Duration::from_secs(5))
            } else {
                identity::acquire_lock(&data)
            };
            let lock_file = match lock_res {
                Ok(Some(f)) => f,
                Ok(None) => {
                    // Exit 0 when another instance already holds rescue.lock: this is expected after
                    // a Windows detached upgrade handover when Task Scheduler checks the task again,
                    // and exiting non-zero would trigger RestartCount retries every minute.
                    eprintln!("stillfail-rescue: another instance already holds {}; exiting 0", identity::lock_path(&data).display());
                    std::process::exit(0);
                }
                Err(e) => {
                    eprintln!("stillfail-rescue: lock failed: {e}");
                    std::process::exit(1);
                }
            };
            lifecycle::cleanup_stale_old_binaries(&data);
            let installed_version = lifecycle::read_installed_version(&data, VERSION);
            if let lifecycle::BootDecision::RolledBack {
                restored_bin,
                from_version,
                to_version,
            } = lifecycle::record_boot_and_maybe_rollback(&data, &installed_version, audit::now_ms())
            {
                let audit_log = audit::AuditLog::new(&data);
                let summary = format!("auto-rollback {from_version} -> {to_version:?} after repeated short boots");
                audit_log.record(audit::AuditEntry {
                    ts_ms: 0,
                    remote_id: "self",
                    workspace: None,
                    path: None,
                    admitted: true,
                    op: "lifecycle.auto_rollback",
                    summary: Some(&summary),
                    reason: Some("stability-window-exceeded"),
                    ok: true,
                    exit_code: None,
                    ms: 0,
                    error: None,
                });
                eprintln!("stillfail-rescue: {summary}; exec {}", restored_bin.display());
                // Release single-instance lock before replacing/restarting into restored binary.
                identity::release_lock(lock_file);
                relaunch_binary(&restored_bin, &args);
            }
            let (secret_key, rescue_id) = match identity::load_or_create_identity(&data) {
                Ok(pair) => pair,
                Err(e) => {
                    eprintln!("stillfail-rescue: identity failed: {e}");
                    std::process::exit(1);
                }
            };
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    eprintln!("stillfail-rescue: runtime build failed: {e}");
                    std::process::exit(1);
                }
            };
            let data_for_relaunch = data.clone();
            let final_mode = rt.block_on(async move {
                let trust = Arc::new(trust::TrustStore::new(&data));
                let audit = Arc::new(audit::AuditLog::new(&data));
                let (tx, rx) = watch::channel(mesh::ShutdownMode::Running);
                let ops = Arc::new(ops::OpsContext::with_shutdown(
                    data.clone(),
                    rescue_id.clone(),
                    VERSION,
                    Some(tx.clone()),
                ));
                #[cfg(debug_assertions)]
                let test_no_relays = std::env::var("STILLFAIL_RESCUE_TEST_NO_RELAYS").as_deref() == Ok("1");
                #[cfg(not(debug_assertions))]
                let test_no_relays = false;
                let bind_addr = if test_no_relays {
                    Some("127.0.0.1:0".parse::<std::net::SocketAddr>().unwrap())
                } else {
                    None
                };
                let dscp = match mesh::parse_dscp_env(std::env::var_os("STILLFAIL_MESH_DSCP").as_deref()) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("stillfail-rescue: invalid STILLFAIL_MESH_DSCP: {e}");
                        std::process::exit(1);
                    }
                };
                let (endpoint, relay_state) = match mesh::bind_endpoint(
                    mesh::MeshConfig {
                        secret_key,
                        bind_addr,
                        disable_relays: test_no_relays,
                        relay_token: identity::read_relay_token(&data),
                        dscp,
                    },
                    &trust,
                )
                .await
                {
                    Ok(pair) => pair,
                    Err(e) => {
                        eprintln!("stillfail-rescue: iroh bind failed: {e}");
                        std::process::exit(1);
                    }
                };
                // Persist validated rescue-owned UDP bind addresses for the main station to sign in `binding v2`.
                let raw_bind_addrs: Vec<String> = endpoint
                    .addr()
                    .ip_addrs()
                    .map(ToString::to_string)
                    .collect();
                let direct_policy = direct::DirectDialPolicy {
                    allow_loopback: test_no_relays,
                };
                let validated_bind = direct::validate_direct_candidates(&raw_bind_addrs, direct_policy);
                let mut direct_addrs_sync = mesh::DirectAddrsSyncState::new();
                direct_addrs_sync.maybe_sync(
                    validated_bind.accepted,
                    std::time::Instant::now(),
                    |addrs| identity::write_direct_addrs(&data, &rescue_id, addrs, audit::now_ms()),
                );
                #[cfg(debug_assertions)]
                if let Ok(addr_file) = std::env::var("STILLFAIL_RESCUE_TEST_ADDR_FILE") {
                    if !addr_file.is_empty() {
                        let addrs: Vec<String> = endpoint
                            .addr()
                            .ip_addrs()
                            .map(|a| a.to_string())
                            .collect();
                        let payload = serde_json::json!({
                            "id": rescue_id,
                            "pid": std::process::id(),
                            "installedVersion": installed_version,
                            "addrs": addrs,
                        });
                        let tmp = format!("{addr_file}.tmp.{}", std::process::id());
                        if std::fs::write(&tmp, payload.to_string()).is_ok() {
                            let _ = std::fs::rename(&tmp, &addr_file);
                        }
                    }
                }
                eprintln!("stillfail-rescue {installed_version} listening on mesh id={rescue_id}");
                tokio::spawn(async move {
                    let _ = wait_shutdown().await;
                    let _ = tx.send(mesh::ShutdownMode::Exit);
                });
                mesh::serve(endpoint, relay_state, trust, audit, ops, rx, direct_addrs_sync).await
            });
            drop(rt);
            if final_mode == mesh::ShutdownMode::ExecUpgrade {
                let target_bin = lifecycle::current_bin_path(&data_for_relaunch);
                eprintln!("stillfail-rescue: self-exec upgraded binary {}", target_bin.display());
                identity::release_lock(lock_file);
                relaunch_binary(&target_bin, &args);
            }
            identity::release_lock(lock_file);
            let exit_code = exit_code_for_shutdown(final_mode);
            if exit_code != 0 {
                eprintln!(
                    "stillfail-rescue: mesh serve ended unexpectedly without shutdown signal (mode={final_mode:?}); exiting {exit_code} so supervisor restarts"
                );
                std::process::exit(exit_code);
            }
        }
        _ => {
            print_usage();
            std::process::exit(2);
        }
    }
}

fn exit_code_for_shutdown(mode: mesh::ShutdownMode) -> i32 {
    match mode {
        mesh::ShutdownMode::Exit => 0,
        // Unexpected exit (e.g. iroh endpoint closed internally without SIGTERM/SIGINT):
        // MUST exit non-zero so systemd RestartPreventExitStatus=0, launchd SuccessfulExit=false,
        // and Windows Task Scheduler immediately restart stillfail-rescue.
        mesh::ShutdownMode::Running | mesh::ShutdownMode::ExecUpgrade => 1,
    }
}

fn relaunch_binary(bin: &std::path::Path, args: &[String]) -> ! {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = std::process::Command::new(bin)
            .args(args)
            .env_remove("STILLFAIL_RESCUE_HANDOVER")
            .exec();
        eprintln!("stillfail-rescue: exec {} failed: {err}", bin.display());
        std::process::exit(1);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        match std::process::Command::new(bin)
            .args(args)
            .env("STILLFAIL_RESCUE_HANDOVER", "1")
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(_) => std::process::exit(0),
            Err(err) => {
                eprintln!("stillfail-rescue: spawn {} failed: {err}", bin.display());
                std::process::exit(1);
            }
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        match std::process::Command::new(bin).args(args).spawn() {
            Ok(_) => std::process::exit(0),
            Err(err) => {
                eprintln!("stillfail-rescue: spawn {} failed: {err}", bin.display());
                std::process::exit(1);
            }
        }
    }
}

async fn wait_shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        let ctrl_c = tokio::signal::ctrl_c();
        match sigterm.as_mut() {
            Some(s) => {
                tokio::select! {
                    _ = ctrl_c => {}
                    _ = s.recv() => {}
                }
            }
            None => {
                let _ = ctrl_c.await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unexpected_endpoint_close_exits_nonzero_while_graceful_shutdown_exits_zero() {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let data = std::env::temp_dir().join(format!(
            "sf-rescue-exit-{}-{}",
            std::process::id(),
            hex::encode(r)
        ));
        std::fs::create_dir_all(data.join("rescue")).unwrap();

        let (sk, rescue_id) = identity::load_or_create_identity(&data).unwrap();
        let trust = Arc::new(trust::TrustStore::new(&data));
        let audit = Arc::new(audit::AuditLog::new(&data));
        let ops = Arc::new(ops::OpsContext::new(data.clone(), rescue_id.clone(), VERSION));

        // 1. Unexpected internal endpoint close without ShutdownMode::Exit -> returns Running -> exit code 1.
        let (ep1, rs1) = mesh::bind_endpoint(
            mesh::MeshConfig {
                secret_key: sk.clone(),
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        let ep1_handle = ep1.clone();
        let (_tx1, rx1) = watch::channel(mesh::ShutdownMode::Running);
        let t1 = tokio::spawn(mesh::serve(
            ep1,
            rs1,
            trust.clone(),
            audit.clone(),
            ops.clone(),
            rx1,
            mesh::DirectAddrsSyncState::new(),
        ));
        ep1_handle.close().await;
        let mode1 = t1.await.unwrap();
        assert_eq!(mode1, mesh::ShutdownMode::Running);
        assert_ne!(exit_code_for_shutdown(mode1), 0);

        // 2. Graceful shutdown signal (ShutdownMode::Exit) -> returns Exit -> exit code 0.
        let (ep2, rs2) = mesh::bind_endpoint(
            mesh::MeshConfig {
                secret_key: sk,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        let (tx2, rx2) = watch::channel(mesh::ShutdownMode::Running);
        let t2 = tokio::spawn(mesh::serve(
            ep2,
            rs2,
            trust,
            audit,
            ops,
            rx2,
            mesh::DirectAddrsSyncState::new(),
        ));
        let _ = tx2.send(mesh::ShutdownMode::Exit);
        let mode2 = t2.await.unwrap();
        assert_eq!(mode2, mesh::ShutdownMode::Exit);
        assert_eq!(exit_code_for_shutdown(mode2), 0);

        let _ = std::fs::remove_dir_all(&data);
    }
}
