#![cfg(windows)]

//! runner.rs's cases on Windows: small `cmd` agents (PowerShell where one must say a pid), the runner talked to over its
//! named pipe as a station would. As there, these wait for what the processes do, with no limit of time.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};
use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
use windows_sys::Win32::Storage::FileSystem::FlushFileBuffers;
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, INFINITE, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_SYNCHRONIZE, TerminateProcess,
    WaitForSingleObject,
};

const BIN: &str = env!("CARGO_BIN_EXE_stillfail-runner");

/// The runner as a command, Windows on ARM64's ghostty-vt.dll found on its PATH (runner/build.rs GHOSTTY_VT_BIN_DIR).
fn runner_command() -> Command {
    let mut command = Command::new(BIN);
    command.env("PATH", runner_path(None));
    command
}

/// PATH for the runner: `extra` first, then Windows on ARM64's ghostty-vt.dll directory, then the test's own PATH.
fn runner_path(extra: Option<&Path>) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(dir) = extra {
        parts.push(dir.display().to_string());
    }
    if let Some(dir) = option_env!("GHOSTTY_VT_BIN_DIR") {
        parts.push(dir.to_string());
    }
    parts.push(std::env::var("PATH").unwrap_or_default());
    parts.join(";")
}

fn tmpdir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("sfr-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

fn alive(pid: i64) -> bool {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        if process.is_null() {
            return false;
        }
        let mut code = 0;
        let ok = GetExitCodeProcess(process, &mut code) != 0;
        CloseHandle(process);
        ok && code == STILL_ACTIVE as u32
    }
}

/// Waits for `pid` to end; one gone already is not found.
fn ends(pid: i64) {
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid as u32);
        if !process.is_null() {
            WaitForSingleObject(process, INFINITE);
            CloseHandle(process);
        }
    }
}

fn kill(pid: i64) {
    unsafe {
        let process = OpenProcess(PROCESS_TERMINATE, 0, pid as u32);
        if !process.is_null() {
            TerminateProcess(process, 1);
            CloseHandle(process);
        }
    }
}

fn cmd(script: &str) -> Vec<String> {
    ["cmd", "/d", "/c", script].map(String::from).to_vec()
}

struct Runner {
    dir: PathBuf,
    info: Value,
    child: Option<Child>,
}

impl Runner {
    fn start(name: &str, script: &str) -> Runner {
        Runner::start_with(name, &[], &cmd(script))
    }

    fn start_with(name: &str, extra: &[&str], agent: &[String]) -> Runner {
        let dir = tmpdir(name);
        let mut child = runner_command()
            .args(["--dir", dir.to_str().unwrap(), "--id", "a"])
            .args(extra)
            .arg("--")
            .args(agent)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let info = ready_line(child.stdout.take().unwrap());
        Runner { dir, info, child: Some(child) }
    }

    fn pid(&self, key: &str) -> i64 {
        self.info[key].as_i64().unwrap()
    }

    fn connect(&self) -> Client {
        let pipe = OpenOptions::new().read(true).write(true).open(self.info["socket"].as_str().unwrap()).unwrap();
        Client { reader: BufReader::new(pipe.try_clone().unwrap()), writer: pipe, said: None }
    }

    fn files(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.dir).map(|d| d.map(|e| e.unwrap().file_name().into_string().unwrap()).collect()).unwrap_or_default();
        names.sort();
        names
    }

    fn exited(&mut self) -> i32 {
        self.child.as_mut().unwrap().wait().unwrap().code().unwrap_or(-1)
    }
}

impl Drop for Runner {
    fn drop(&mut self) {
        kill(self.pid("pid"));
        kill(self.pid("runner"));
        if let Some(child) = self.child.as_mut() {
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn ready_line(stdout: impl std::io::Read) -> Value {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let info: Value = serde_json::from_str(&line).unwrap_or_else(|e| panic!("ready line {line:?}: {e}"));
    assert_eq!(info["ready"], json!(true));
    let mut rest = String::new();
    reader.read_line(&mut rest).unwrap();
    assert_eq!(rest, "", "stdout closes after the ready line");
    info
}

struct Client {
    reader: BufReader<File>,
    writer: File,
    /// What the runner said as it was attached to (where it begins): kept aside, the rest read on past it.
    said: Option<Value>,
}

impl Client {
    fn send(&mut self, message: Value) {
        self.writer.write_all(format!("{message}\n").as_bytes()).unwrap();
    }

    fn recv(&mut self) -> Option<Value> {
        loop {
            let mut line = String::new();
            let message: Value = match self.reader.read_line(&mut line) {
                Ok(0) => return None,
                Ok(_) => serde_json::from_str(&line).unwrap(),
                Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe || e.raw_os_error() == Some(233) => return None,
                Err(e) => panic!("reading from the runner: {e}"),
            };
            if message["op"] != "attached" {
                return Some(message);
            }
            self.said = Some(message);
        }
    }

    /// A pipe has no half close: `leave` asks the runner to end the connection once it has read up to it, which is
    /// what reading to the end after a shutdown is on a socket.
    fn leave(mut self) {
        self.send(json!({"op": "leave"}));
        unsafe { FlushFileBuffers(self.writer.as_raw_handle() as _) };
        while self.recv().is_some() {}
    }

    fn write(&mut self, data: &[u8]) {
        self.send(json!({"op": "write", "data": B64.encode(data)}));
    }

    fn read_until(&mut self, at: &mut [u64; 2], got: &mut [Vec<u8>; 2], stream: usize, want: usize) {
        while got[stream].len() < want {
            let message = self.recv().expect("connection ended");
            assert_eq!(message["op"], "out", "{message}");
            self.take(message, at, got);
        }
    }

    fn take(&mut self, message: Value, at: &mut [u64; 2], got: &mut [Vec<u8>; 2]) {
        let i = match message["stream"].as_str() {
            Some("out") => 0,
            Some("err") => 1,
            other => panic!("stream {other:?}"),
        };
        assert_eq!(message["at"].as_u64().unwrap(), at[i], "offsets run on: {message}");
        let data = B64.decode(message["data"].as_str().unwrap()).unwrap();
        at[i] += data.len() as u64;
        got[i].extend(data);
    }

    fn until_exit(&mut self, mut at: [u64; 2]) -> ([Vec<u8>; 2], Value) {
        let mut got = [vec![], vec![]];
        loop {
            let message = self.recv().expect("connection ended before the exit");
            if message["op"] == "exit" {
                return (got, message);
            }
            assert_eq!(message["op"], "out", "{message}");
            self.take(message, &mut at, &mut got);
        }
    }

    fn handled(&mut self) {
        self.send(json!({"op": "nothing"}));
        let said = self.recv().expect("connection ended");
        assert_eq!(said["error"], "unknown op \"nothing\"", "{said}");
    }
}

#[test]
fn the_ready_line_says_where_everything_is() {
    let runner = Runner::start("ready", "set /p x=");
    let info = &runner.info;
    let dir = runner.dir.to_str().unwrap();
    assert_eq!(info["id"], "a");
    assert_eq!(info["program"], "cmd");
    let socket = info["socket"].as_str().unwrap();
    assert!(socket.starts_with(r"\\.\pipe\stillfail-runner-") && socket.ends_with("-a"), "{socket}");
    assert_eq!(info["out"], format!(r"{dir}\a.out"));
    assert_eq!(info["err"], format!(r"{dir}\a.err"));
    assert_eq!(info["runner"].as_u64().unwrap(), runner.child.as_ref().unwrap().id() as u64);
    assert_eq!(info["pid"], info["pgid"]);
    assert_ne!(info["pid"], info["runner"]);
    let mut on_disk: Value = serde_json::from_str(&fs::read_to_string(runner.dir.join("a.json")).unwrap()).unwrap();
    on_disk["ready"] = json!(true);
    assert_eq!(&on_disk, info);
    // The pipe is no file of the directory.
    assert_eq!(runner.files(), ["a.err", "a.json", "a.out"]);
}

#[test]
fn output_comes_with_its_offsets_then_the_exit_and_again_on_the_next_attach() {
    let runner = Runner::start("offsets", "<nul set /p =abc& 1>&2 <nul set /p =def& ping -n 1 127.0.0.1 >nul& <nul set /p =ghi& 1>&2 <nul set /p =jk& exit /b 3");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, err], exit) = client.until_exit([0, 0]);
    assert_eq!(out, b"abcghi");
    assert_eq!(err, b"defjk");
    assert_eq!(exit, json!({"op": "exit", "code": 3, "signal": null}));
    assert_eq!(fs::read(runner.dir.join("a.out")).unwrap(), b"abcghi");
    assert_eq!(fs::read(runner.dir.join("a.err")).unwrap(), b"defjk");
    let mut again = runner.connect();
    again.send(json!({"op": "attach"}));
    let ([out, err], exit) = again.until_exit([0, 0]);
    assert_eq!((out.as_slice(), err.as_slice()), (&b"abcghi"[..], &b"defjk"[..]));
    assert_eq!(exit["code"], 3);
}

#[test]
fn the_exit_comes_once_the_output_had_its_time_though_a_child_holds_it_open() {
    // `start /b` leaves a ping holding the agent's output open after it exits.
    let runner = Runner::start_with("held", &["--settle-ms", "0"], &cmd("start /b ping -n 600 127.0.0.1& exit /b 0"));
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (_, exit) = client.until_exit([0, 0]);
    assert_eq!(exit["code"], 0);
    client.send(json!({"op": "signal", "signal": "KILL", "group": true}));
}

#[test]
fn a_second_connection_attaching_resumes_from_the_ack() {
    let runner = Runner::start("ack", "echo one& set /p x=& echo two");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 5);
    assert_eq!(got[0], b"one\r\n");
    client.send(json!({"op": "ack", "out": 9, "err": 0}));
    assert_eq!(client.recv().unwrap()["op"], "error", "an ack past the end is refused");
    client.send(json!({"op": "ack", "out": 2, "err": 0}));
    client.leave();

    let mut second = runner.connect();
    second.send(json!({"op": "attach"}));
    let (mut at, mut got) = ([2, 0], [vec![], vec![]]);
    second.read_until(&mut at, &mut got, 0, 3);
    assert_eq!(got[0], b"e\r\n");
    second.send(json!({"op": "ack", "out": 5}));
    second.leave();

    let mut third = runner.connect();
    third.send(json!({"op": "attach"}));
    third.handled();
    third.write(b"go\r\n");
    let ([out, _], exit) = third.until_exit([5, 0]);
    assert_eq!(out, b"two\r\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn stdin_is_written_and_closed() {
    let runner = Runner::start("stdin", "set /p x=& call echo %x%& set /p y=& echo end");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.write(b"hello\r\n");
    let (mut at, mut got) = ([0, 0], [vec![], vec![]]);
    client.read_until(&mut at, &mut got, 0, 7);
    assert_eq!(got[0], b"hello\r\n");
    client.send(json!({"op": "write", "data": "not base64!"}));
    assert_eq!(client.recv().unwrap()["op"], "error");
    client.send(json!({"op": "close_stdin"}));
    let ([out, _], exit) = client.until_exit(at);
    assert_eq!(out, b"end\r\n");
    assert_eq!(exit["code"], 0);
}

/// The agent starts a ping and says its pid.
fn agent_with_grandchild(name: &str) -> (Runner, Client, i64) {
    let script = "$p = Start-Process ping.exe -ArgumentList '-n','600','127.0.0.1' -NoNewWindow -PassThru -RedirectStandardOutput NUL; $p.Id; Wait-Process -Id $p.Id";
    let agent = ["powershell", "-NoProfile", "-NonInteractive", "-Command", script].map(String::from);
    let runner = Runner::start_with(name, &[], &agent);
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let mut got = [vec![], vec![]];
    let mut at = [0, 0];
    while !got[0].ends_with(b"\n") {
        let want = got[0].len() + 1;
        client.read_until(&mut at, &mut got, 0, want);
    }
    let grandchild: i64 = String::from_utf8(got[0].clone()).unwrap().trim().parse().unwrap();
    assert!(alive(grandchild));
    (runner, client, grandchild)
}

#[test]
fn signal_to_the_group_takes_the_grandchild_too() {
    let (_runner, mut client, grandchild) = agent_with_grandchild("group");
    client.send(json!({"op": "signal", "signal": "TERM", "group": true}));
    let (_, exit) = client.until_exit([0, 0]);
    assert_eq!(exit, json!({"op": "exit", "code": null, "signal": "TERM"}));
    ends(grandchild);
    client.send(json!({"op": "signal", "signal": "TERM"}));
    assert_eq!(client.recv().unwrap()["error"], "signal: the agent has exited");
    client.send(json!({"op": "signal", "signal": "STOP"}));
    assert_eq!(client.recv().unwrap()["op"], "error");
}

#[test]
fn signal_to_the_agent_alone_leaves_the_grandchild() {
    let (runner, mut client, grandchild) = agent_with_grandchild("alone");
    client.send(json!({"op": "signal", "signal": "KILL", "group": false}));
    let (_, exit) = client.until_exit([0, 0]);
    assert_eq!(exit["signal"], "KILL");
    assert!(alive(grandchild), "only the agent was ended");
    // Its job outlives it: what it started can still be ended through it.
    client.send(json!({"op": "signal", "signal": "KILL", "group": true}));
    ends(grandchild);
    drop(runner);
}

#[test]
fn done_after_the_exit_removes_the_files_and_ends_the_runner() {
    let mut runner = Runner::start("done", "<nul set /p =hi");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], _) = client.until_exit([0, 0]);
    assert_eq!(out, b"hi");
    client.send(json!({"op": "done"}));
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
    assert!(client.recv().is_none());
}

#[test]
fn done_while_running_ends_nothing_and_cleans_up_once_the_agent_exits() {
    let mut runner = Runner::start("done-early", "set /p x=");
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.send(json!({"op": "done"}));
    client.handled();
    assert!(alive(runner.pid("pid")));
    assert_eq!(runner.files().len(), 3);
    client.write(b"x\r\n");
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
}

#[test]
fn a_new_connection_replaces_the_old() {
    let runner = Runner::start("replace", "set /p x=& call echo %x%");
    let mut first = runner.connect();
    first.send(json!({"op": "attach"}));
    first.handled();
    let mut second = runner.connect();
    second.send(json!({"op": "attach"}));
    assert!(first.recv().is_none(), "the old connection is closed");
    second.write(b"hi\r\n");
    let ([out, _], exit) = second.until_exit([0, 0]);
    assert_eq!(out, b"hi\r\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn after_the_exit_without_done_it_cleans_up_by_itself() {
    let mut runner = Runner::start_with("linger", &["--linger-ms", "300"], &cmd("exit /b 0"));
    assert_eq!(runner.exited(), 0);
    assert!(runner.files().is_empty(), "{:?}", runner.files());
}

#[test]
fn the_runner_and_its_agent_outlive_the_process_that_started_it() {
    // The starter is killed while the agent runs, as a station crashing would be.
    let dir = tmpdir("parent");
    let mut starter = Command::new("cmd")
        .args(["/d", "/c"])
        // Quoted whole: cmd takes the outer quotes off (more than two quotes in all).
        .raw_arg(format!("\"\"{BIN}\" --dir {} --id a -- cmd /d /c \"set /p x=& call echo got %x%\"& ping -n 600 127.0.0.1 >nul\"", dir.display()))
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(starter.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let info: Value = serde_json::from_str(&line).unwrap_or_else(|e| panic!("ready line {line:?}: {e}"));
    starter.kill().unwrap();
    starter.wait().unwrap();
    let runner = Runner { dir, info, child: None };
    assert!(alive(runner.pid("runner")));
    assert!(alive(runner.pid("pid")));
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    client.write(b"hi\r\n");
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(out, b"got hi\r\n");
    assert_eq!(exit["code"], 0);
}

#[test]
fn a_start_that_fails_says_why_and_leaves_nothing() {
    let dir = tmpdir("fail");
    let out = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", r"C:\nonexistent\agent.exe"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains(r"cannot start C:\nonexistent\agent.exe"), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    let _ = fs::remove_dir_all(&dir);

    let usage = runner_command().args(["--id", "a", "--", "cmd"]).output().unwrap();
    assert_eq!(usage.status.code(), Some(2));
    let bad = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", r"a\b", "--", "cmd"]).output().unwrap();
    assert_eq!(bad.status.code(), Some(2));
}

#[test]
fn a_pid_taken_by_a_later_process_does_not_hold_the_id() {
    let dir = tmpdir("reused");
    fs::create_dir_all(&dir).unwrap();
    let mut later = Command::new("cmd").args(["/c", "pause"]).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    // As a runner gone long ago left it, its pid given to a process started since.
    fs::write(dir.join("a.json"), json!({ "id": "a", "runner": later.id(), "startedAt": 1 }).to_string()).unwrap();
    let mut child = runner_command().args(["--dir", dir.to_str().unwrap(), "--id", "a", "--"]).args(cmd("set /p x=")).stdout(Stdio::piped()).spawn().unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    assert_ne!(runner.pid("runner"), i64::from(later.id()));
    later.kill().unwrap();
    later.wait().unwrap();
}

#[test]
fn a_second_runner_for_a_live_id_is_refused() {
    let runner = Runner::start("twice", "set /p x=");
    let out = runner_command().args(["--dir", runner.dir.to_str().unwrap(), "--id", "a", "--", "cmd", "/c", "exit"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("already"));
    assert!(alive(runner.pid("pid")));
    assert_eq!(runner.files().len(), 3);
}

#[test]
fn a_bare_name_is_found_on_path_as_a_shell_would_a_cmd_too() {
    // npm puts `codex` there as `codex.cmd`.
    let bin = tmpdir("pathext-bin");
    fs::create_dir_all(&bin).unwrap();
    // As npm's shims pass them on: `%*`, the arguments as Rust quoted them for cmd.
    fs::write(bin.join("sayit.cmd"), "@echo said %*\r\n").unwrap();
    let dir = tmpdir("pathext");
    let path = runner_path(Some(&bin));
    let mut child = runner_command()
        .args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "sayit", "a b&c"])
        .env("PATH", path)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(String::from_utf8_lossy(&out), "said \"a b&c\"\r\n");
    assert_eq!(exit["code"], 0);
    let _ = fs::remove_dir_all(&bin);
}

/// npm's shim for a package's command, as cmd-shim writes it.
const NPM_SHIM: &str = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\said\\cli.js\" %*\r\n";

#[test]
fn an_npm_shim_runs_its_script_with_node_so_a_newline_in_an_argument_gets_through() {
    // cmd cannot pass a newline (Rust refuses to try); an agent's instructions have them. Vite+'s shim hands on to npm's.
    let bin = tmpdir("shim-bin");
    let npm = bin.join("npm");
    fs::create_dir_all(npm.join("node_modules").join("said")).unwrap();
    fs::write(npm.join("node_modules").join("said").join("cli.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))").unwrap();
    fs::write(npm.join("said.cmd"), NPM_SHIM).unwrap();
    fs::write(bin.join("said.cmd"), format!("@echo off\r\n\"{}\" %*\r\nexit /b %ERRORLEVEL%\r\n", npm.join("said.cmd").display())).unwrap();
    let dir = tmpdir("shim");
    let path = runner_path(Some(&bin));
    let mut child = runner_command()
        .args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "said", "two\nlines", "100%", "\"quoted\""])
        .env("PATH", path)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(String::from_utf8_lossy(&out), r#"["two\nlines","100%","\"quoted\""]"#);
    assert_eq!(exit["code"], 0);
    let _ = fs::remove_dir_all(&bin);
}

#[test]
fn a_bat_call_forwarder_with_comments_and_endlocal_unshims_multiline_args() {
    let bin = tmpdir("bat-shim-bin");
    let npm = bin.join("npm");
    fs::create_dir_all(npm.join("node_modules").join("said")).unwrap();
    fs::write(npm.join("node_modules").join("said").join("cli.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))").unwrap();
    fs::write(npm.join("said.cmd"), NPM_SHIM).unwrap();
    fs::write(
        bin.join("said.bat"),
        format!(
            "@echo off\r\nsetlocal\r\nREM forwarder\r\n:: comment\r\ncall \"{}\" %*\r\nendlocal\r\nexit /b %ERRORLEVEL%\r\n",
            npm.join("said.cmd").display()
        ),
    )
    .unwrap();
    let dir = tmpdir("bat-shim");
    let path = runner_path(Some(&bin));
    let mut child = runner_command()
        .args(["--dir", dir.to_str().unwrap(), "--id", "a", "--", "said", "two\nlines", "three\r\nlines"])
        .env("PATH", path)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let info = ready_line(child.stdout.take().unwrap());
    let runner = Runner { dir, info, child: Some(child) };
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let ([out, _], exit) = client.until_exit([0, 0]);
    assert_eq!(String::from_utf8_lossy(&out), r#"["two\nlines","three\r\nlines"]"#);
    assert_eq!(exit["code"], 0);
    let _ = fs::remove_dir_all(&bin);
}

#[test]
fn what_the_starter_holds_inheritable_is_not_held_by_the_runner_or_its_agent() {
    // A pipe's write end the starter has as inheritable (as Node's own stdio is when it starts the runner): Windows hands
    // it down, and the runner (and so its agent) would keep it open while they live.
    let (mut read, write) = std::io::pipe().unwrap();
    unsafe {
        windows_sys::Win32::Foundation::SetHandleInformation(write.as_raw_handle() as _, windows_sys::Win32::Foundation::HANDLE_FLAG_INHERIT, 1)
    };
    let runner = Runner::start("inherit", "set /p x=");
    drop(write);
    // Nobody else holds it: its end comes, though the runner and the agent run on.
    let mut rest = Vec::new();
    std::io::Read::read_to_end(&mut read, &mut rest).unwrap();
    assert!(alive(runner.pid("runner")) && alive(runner.pid("pid")));
}

/// `--job`: a command and what it starts, held as a process group holds them on Unix.
fn job(script: &str) -> Child {
    runner_command().args(["--job", "--", "cmd", "/d", "/c", script]).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap()
}

#[test]
fn a_job_says_what_its_command_says_and_ends_with_its_code() {
    let out = job("echo hi& 1>&2 echo there& exit /b 7").wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(7));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "hi\r\n");
    assert_eq!(String::from_utf8_lossy(&out.stderr), "there\r\n");
}

#[test]
fn a_job_ends_once_what_its_command_left_behind_has_ended_too() {
    // The ping outlives cmd; the job is over once it ends (as a group lives while a member does).
    let started = std::time::Instant::now();
    let out = job("start /b ping -n 3 127.0.0.1 >nul& exit /b 4").wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(4));
    // ping -n 3 takes about two seconds: the job waited for it.
    assert!(started.elapsed() >= std::time::Duration::from_millis(1500), "{:?}", started.elapsed());
}

#[test]
fn ending_a_job_ends_what_its_command_left_behind_whose_parent_is_gone() {
    // PowerShell starts a ping, says its pid and exits: the ping's parent is gone, so no process tree has it.
    let script = "$p = Start-Process ping.exe -ArgumentList '-n','600','127.0.0.1' -NoNewWindow -PassThru -RedirectStandardOutput NUL; $p.Id";
    let mut runner = runner_command()
        .args(["--job", "--", "powershell", "-NoProfile", "-NonInteractive", "-Command", script])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(runner.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let ping: i64 = line.trim().parse().unwrap();
    assert!(alive(ping));
    // What the station does to end a job's group on Windows: end the runner that holds it.
    runner.kill().unwrap();
    runner.wait().unwrap();
    ends(ping);
}

#[test]
fn a_pty_runs_a_program_in_conpty_and_answers_its_screen_and_resize() {
    let runner = Runner::start_with(
        "conpty",
        &["--pty", "60x18"],
        &cmd("echo CONPTY_READY& set /p line=& echo GOT:%line%"),
    );
    assert_eq!(runner.info["pty"], json!(true));
    assert_eq!(runner.info["cols"], json!(60));
    assert_eq!(runner.info["rows"], json!(18));
    let mut client = runner.connect();
    client.send(json!({"op": "attach"}));
    let mut out = Vec::new();
    while !String::from_utf8_lossy(&out).contains("CONPTY_READY") {
        let m = client.recv().unwrap();
        if m["op"] == "out" {
            out.extend(B64.decode(m["data"].as_str().unwrap()).unwrap());
        }
    }
    client.send(json!({"op": "resize", "cols": 72, "rows": 22}));
    client.send(json!({"op": "screen"}));
    let screen = loop {
        let m = client.recv().unwrap();
        if m["op"] == "screen" {
            break m;
        }
        if m["op"] == "out" {
            out.extend(B64.decode(m["data"].as_str().unwrap()).unwrap());
        }
    };
    assert_eq!(screen["cols"], json!(72));
    assert_eq!(screen["rows"], json!(22));
    let snap = String::from_utf8_lossy(&B64.decode(screen["data"].as_str().unwrap()).unwrap()).into_owned();
    assert!(snap.contains("CONPTY_READY"), "{snap:?}");
    client.send(json!({"op": "write", "data": B64.encode(b"hello\r\n")}));
    let ([rest, _], exit) = client.until_exit([out.len() as u64, 0]);
    out.extend(rest);
    assert!(String::from_utf8_lossy(&out).contains("GOT:hello"), "{:?}", String::from_utf8_lossy(&out));
    assert_eq!(exit["code"], 0);
}

#[test]
fn relay_pty_runs_a_program_on_a_conpty_of_the_size_asked_on_the_runners_pipes() {
    // A sign-in's command that reads only from a terminal (platform/windows.ts terminalSoon): its output on the
    // runner's stdout, the runner's stdin typed into it.
    let mut child = runner_command()
        .args(["--relay-pty", "--size", "1000x40"])
        .args(cmd("mode con & set /p line=code: & echo GOT:%line%"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut out = Vec::new();
    let mut buf = [0u8; 4096];
    // (`mode con` says the columns; the prompt after them ends no line, and comes before anything is typed)
    while !(String::from_utf8_lossy(&out).contains("1000") && String::from_utf8_lossy(&out).contains("code:")) {
        let n = std::io::Read::read(&mut stdout, &mut buf).unwrap();
        assert!(n > 0, "{:?}", String::from_utf8_lossy(&out));
        out.extend_from_slice(&buf[..n]);
    }
    child.stdin.as_mut().unwrap().write_all(b"hello\r\n").unwrap();
    std::io::Read::read_to_end(&mut stdout, &mut out).unwrap();
    assert!(String::from_utf8_lossy(&out).contains("GOT:hello"), "{:?}", String::from_utf8_lossy(&out));
    assert_eq!(child.wait().unwrap().code(), Some(0));
}

/// A job's command fenced to 256 MiB (`STILLFAIL_JOB_MEMORY_LIMIT_BYTES`): it is refused what goes over, where without
/// the variable (the default fence, most of the machine) it is given it.
#[test]
fn a_job_is_refused_memory_over_its_fence() {
    let script = "try { $a = New-Object byte[] (512MB); $a[0] = 1; 'given' } catch { 'refused' }";
    let run = |limit: Option<&str>| {
        let mut command = runner_command();
        command.args(["--job", "--", "powershell", "-NoProfile", "-NonInteractive", "-Command", script]);
        match limit {
            Some(bytes) => command.env("STILLFAIL_JOB_MEMORY_LIMIT_BYTES", bytes),
            None => command.env_remove("STILLFAIL_JOB_MEMORY_LIMIT_BYTES"),
        };
        let out = command.output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    assert_eq!(run(Some("268435456")), "refused");
    assert_eq!(run(None), "given");
    assert_eq!(run(Some("0")), "given");
}

/// `--ps`: every process with its parent, what it committed and its executable, as the station's memory watch reads them.
#[test]
fn ps_lists_each_process_with_its_parent_memory_and_program() {
    let mut ping = Command::new("ping").args(["-n", "600", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
    let out = runner_command().arg("--ps").output().unwrap();
    let _ = ping.kill();
    let _ = ping.wait();
    assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
    let table: Value = serde_json::from_slice(&out.stdout).unwrap();
    let table = table.as_array().unwrap();
    let find = |pid: u32| table.iter().find(|p| p["pid"] == json!(pid)).unwrap_or_else(|| panic!("pid {pid} not listed"));
    let child = find(ping.id());
    assert_eq!(child["ppid"], json!(std::process::id()));
    assert!(child["bytes"].as_u64().unwrap() > 0, "{child}");
    assert!(child["command"].as_str().unwrap().to_ascii_lowercase().ends_with("\\ping.exe"), "{child}");
    assert!(find(std::process::id())["bytes"].as_u64().unwrap() > 0);
}

/// How many times each thread of `pid` is suspended (taken from SuspendThread's answer, then given back).
fn suspended(pid: u32) -> Vec<u32> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next};
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, SuspendThread, THREAD_SUSPEND_RESUME};
    let mut counts = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        let mut more = Thread32First(snapshot, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if !thread.is_null() {
                    let previous = SuspendThread(thread);
                    assert_ne!(previous, u32::MAX, "thread {} of {pid} not suspended to look", entry.th32ThreadID);
                    counts.push(previous);
                    ResumeThread(thread);
                    CloseHandle(thread);
                }
            }
            more = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    counts
}

/// `--suspend` and `--resume`: every thread of each process held, then let go on (SIGSTOP and SIGCONT elsewhere), the
/// processes of a unit in one call.
#[test]
fn suspend_holds_every_thread_and_resume_lets_them_go() {
    let start = || Command::new("ping").args(["-n", "600", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
    let (mut a, mut b) = (start(), start());
    let pids = [a.id().to_string(), b.id().to_string()];
    let status = |flag: &str, pids: &[String]| runner_command().arg(flag).args(pids).status().unwrap().code();
    assert_eq!(status("--suspend", &pids), Some(0));
    for pid in [a.id(), b.id()] {
        let held = suspended(pid);
        assert!(!held.is_empty() && held.iter().all(|&n| n >= 1), "{pid}: {held:?}");
    }
    assert_eq!(status("--resume", &pids), Some(0));
    for pid in [a.id(), b.id()] {
        let going = suspended(pid);
        assert!(!going.is_empty() && going.iter().all(|&n| n == 0), "{pid}: {going:?}");
    }
    // One not there fails the call, the others still done.
    let gone = a.id();
    let _ = a.kill();
    let _ = a.wait();
    drop(a);
    let mixed = [gone.to_string(), b.id().to_string()];
    assert_eq!(status("--suspend", &mixed), Some(1));
    let held = suspended(b.id());
    assert!(!held.is_empty() && held.iter().all(|&n| n >= 1), "{held:?}");
    assert_eq!(status("--resume", &[b.id().to_string()]), Some(0));
    let _ = b.kill();
    let _ = b.wait();
    // Never itself nor pid 0; what is not a pid is a usage error.
    assert_eq!(status("--suspend", &["0".to_string()]), Some(1));
    assert_eq!(status("--suspend", &["x".to_string()]), Some(2));
    assert_eq!(status("--suspend", &[]), Some(2));
}
