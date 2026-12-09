//! stillfail-runner: keeps one agent process (claude, codex app-server) for the station, so the agent outlives the
//! station restarting or crashing (docs/station-ts-native.md, section 1). With `--pty` it keeps a person's terminal
//! the same way: its program on a pseudo-terminal, its output as an agent's stdout, and its screen (src/ghostty.rs).
//!
//! The runner holds the agent's stdin and appends its stdout and stderr to `<id>.out` and `<id>.err` as they come. A
//! station attaches on `<id>.sock` and is sent what it has not acknowledged yet, then whatever follows; the agent's
//! exit comes after all of its output.
//!
//! What it does through the system (the socket, the agent's group, signals) is `sys`'s: Unix's, or Windows' (a named
//! pipe for the socket, a job object for the group).

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};

mod ghostty;
mod job_memory;
mod shim;
#[cfg_attr(unix, path = "sys/unix.rs")]
#[cfg_attr(windows, path = "sys/windows.rs")]
mod sys;

use sys::{Agent, Conn, Listener, Proc, PtyMaster};

/// What a station may ask to be sent to the agent.
#[derive(Clone, Copy)]
enum Signal {
    Term,
    Kill,
    Int,
}

const USAGE: &str = "usage: stillfail-runner --dir <run/runners> --id <id> [--cwd <dir>] [--pty <cols>x<rows>] -- <program> <args…>
       (Windows) stillfail-runner --job -- <program> <args…>
       (Windows) stillfail-runner --ps | --suspend <pid>… | --resume <pid>…";
/// How long a runner whose agent has exited waits for a `done` before it cleans up by itself.
const LINGER: Duration = Duration::from_secs(24 * 3600);
/// After the agent exits, how long its output may take to end (something it started can hold the pipes open).
const SETTLE: Duration = Duration::from_secs(1);
/// Most bytes in one `out` message.
const CHUNK: usize = 64 * 1024;
/// Recent stdout bytes kept in memory (a power of two) so live `push` sends them without reading `<id>.out` from disk.
const OUT_WINDOW: usize = 256 * 1024;
const STREAMS: [&str; 2] = ["out", "err"];
/// How much of a stream acknowledged is let go of at once: its file keeps its length (offsets stay as they were), the
/// disk under what was acknowledged is given back (sys::punch), so a long-running stream does not consume disk indefinitely.
const PUNCH_EVERY: u64 = 32 * 1024 * 1024;

struct Args {
    dir: PathBuf,
    id: String,
    cwd: Option<PathBuf>,
    linger: Duration,
    settle: Duration,
    /// A terminal's program, on a pseudo-terminal of this many columns and rows (a person's terminal, opened from the
    /// app: the station's mesh/terminals.ts), rather than an agent on pipes.
    pty: Option<(u16, u16)>,
    program: String,
    args: Vec<String>,
}

#[derive(Clone)]
struct Paths {
    sock: PathBuf,
    json: PathBuf,
    out: PathBuf,
    err: PathBuf,
}

impl Paths {
    /// Removes `.out`, `.err`, and `.sock` before the `.json` ownership sentinel checked by `live_runner`:
    /// once `.json` is gone a finishing runner never touches `.out`/`.err`/`.sock` that a successor of the same id
    /// may have already recreated.
    fn remove(&self) {
        self.remove_with(|path, is_socket| {
            if is_socket {
                sys::remove_socket(path);
            } else {
                let _ = fs::remove_file(path);
            }
        });
    }

    fn remove_with(&self, mut unlink: impl FnMut(&Path, bool)) {
        for path in [&self.out, &self.err] {
            unlink(path, false);
        }
        unlink(&self.sock, true);
        unlink(&self.json, false);
    }
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    /// The agent, and its group.
    agent: Agent,
    paths: Paths,
    /// Read handles on `<id>.out` and `<id>.err`, which is where what is sent comes from.
    files: [File; 2],
    stdin: Sender<Option<Vec<u8>>>,
    linger: Duration,
    settle: Duration,
    /// Where it keeps a terminal: its side of the pseudo-terminal and the screen its output has made.
    pty: Option<Pty>,
}

/// A terminal's side of its pseudo-terminal, which it is resized by, and its screen (src/ghostty.rs) with how much of
/// its output (stdout's offset) has been written to it: one who opens the terminal is given that screen, then its
/// output from there.
struct Pty {
    master: PtyMaster,
    screen: Mutex<(ghostty::Screen, u64)>,
}

/// Recent stdout bytes `[start .. end)` kept in a ring buffer indexed by `offset & (OUT_WINDOW - 1)`.
#[derive(Default)]
struct OutRing {
    buf: Vec<u8>,
    start: u64,
    end: u64,
}

impl OutRing {
    fn append(&mut self, at: u64, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        if self.buf.is_empty() {
            self.buf.resize(OUT_WINDOW, 0);
            self.start = at;
            self.end = at;
        } else if at != self.end {
            self.start = at;
            self.end = at;
        }
        let (write_at, slice) = if data.len() >= OUT_WINDOW {
            let skip = data.len() - OUT_WINDOW;
            (at + skip as u64, &data[skip..])
        } else {
            (at, data)
        };
        let idx = (write_at as usize) & (OUT_WINDOW - 1);
        let first = slice.len().min(OUT_WINDOW - idx);
        self.buf[idx..idx + first].copy_from_slice(&slice[..first]);
        if first < slice.len() {
            self.buf[..slice.len() - first].copy_from_slice(&slice[first..]);
        }
        self.end = at + data.len() as u64;
        self.start = self.start.max(self.end.saturating_sub(OUT_WINDOW as u64));
    }

    fn copy_at(&self, at: u64, dst: &mut [u8]) -> bool {
        let Some(upto) = at.checked_add(dst.len() as u64) else {
            return false;
        };
        if self.buf.is_empty() || at < self.start || upto > self.end {
            return false;
        }
        if dst.is_empty() {
            return true;
        }
        let n = dst.len();
        let idx = (at as usize) & (OUT_WINDOW - 1);
        let first = n.min(OUT_WINDOW - idx);
        dst[..first].copy_from_slice(&self.buf[idx..idx + first]);
        if first < n {
            dst[first..].copy_from_slice(&self.buf[..n - first]);
        }
        true
    }
}

#[derive(Default)]
struct State {
    /// Bytes of each stream written to its file so far.
    len: [u64; 2],
    /// Hot in-memory ring of recent stdout bytes so live pushes skip `read_exact_at` disk syscalls.
    out_ring: OutRing,
    eof: [bool; 2],
    /// The agent has ended (not reaped yet, maybe): its pid is no longer to be signalled alone.
    exiting: bool,
    exit: Option<Value>,
    /// The agent has exited and its output has ended (or had its time to): the exit may be sent.
    settled: bool,
    acked: [u64; 2],
    /// Up to where each stream's file was let go of (`PUNCH_EVERY`).
    punched: [u64; 2],
    /// Where of stdout the station keeps what it reads again after a crash, as told with its last ack (`keep`): said to
    /// each station that attaches, with what was acknowledged then, which came in the same message.
    keep: Option<u64>,
    /// The current connection, by number; a new one closes the one before.
    conn: u64,
    current: Option<Conn>,
    /// What the current connection is being sent, once it has attached.
    push: Option<Push>,
    /// Counts attaches, so that a send in flight while the client re-attaches does not move the new cursor.
    epoch: u64,
    /// `done` came while the agent was running: clean up once it exits.
    done: bool,
}

struct Push {
    epoch: u64,
    at: [u64; 2],
    /// What was kept with the ack it begins from (`at`), as it was attached.
    keep: Option<u64>,
    exit_sent: bool,
    /// Whether where it begins (what was acknowledged, and kept) was said first.
    said: bool,
}

fn main() {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    // A child of a bridge already kept by a runner (its controlling terminal private to the bridge), or a command that
    // reads only from a terminal (a sign-in's on Windows, where there is no `script`: platform/windows.ts terminalSoon),
    // on a pseudo-terminal of `--size` (120x36 by default).
    if raw.first().map(String::as_str) == Some("--relay-pty") {
        let (size, rest) = match raw.get(1..) {
            Some([flag, size, rest @ ..]) if flag == "--size" => (pty_size(size), rest),
            Some(rest) => (Some((120, 36)), rest),
            None => (None, &[][..]),
        };
        match (size, rest) {
            (Some((cols, rows)), [program, args @ ..]) => match relay_pty(program, args, cols, rows) {
                Ok(code) => std::process::exit(code),
                Err(error) => eprintln!("stillfail-runner: {error}"),
            },
            _ => eprintln!("stillfail-runner: --relay-pty [--size <cols>x<rows>] <program> [args...]"),
        }
        std::process::exit(1);
    }
    // Windows only: a job's process group (see sys::run_job).
    #[cfg(windows)]
    if raw.first().map(String::as_str) == Some("--job") {
        match raw.get(1).map(String::as_str) {
            Some("--") if raw.len() > 2 => sys::run_job(&raw[2], &raw[3..]),
            _ => {
                eprintln!("stillfail-runner: usage: stillfail-runner --job -- <program> <args…>");
                std::process::exit(2);
            }
        }
    }
    // Windows only: the processes for the station's watch over memory, and pausing one (platform/windows.ts).
    #[cfg(windows)]
    if let Some(flag @ ("--ps" | "--suspend" | "--resume")) = raw.first().map(String::as_str) {
        let pids: Option<Vec<u32>> = raw[1..].iter().map(|pid| pid.parse().ok()).collect();
        match (flag, pids) {
            ("--ps", Some(pids)) if pids.is_empty() => std::process::exit(sys::print_processes()),
            ("--suspend" | "--resume", Some(pids)) if !pids.is_empty() => std::process::exit(sys::suspend(&pids, flag == "--suspend")),
            _ => {
                eprintln!("stillfail-runner: usage: stillfail-runner --ps | --suspend <pid>… | --resume <pid>…");
                std::process::exit(2);
            }
        }
    }
    let args = match parse_args(raw) {
        Ok(args) => args,
        Err(e) => {
            eprintln!("stillfail-runner: {e}\n{USAGE}");
            std::process::exit(2);
        }
    };
    sys::leave_session();
    let (shared, listener) = match start(&args) {
        Ok(started) => started,
        Err(e) => {
            eprintln!("stillfail-runner: {e}");
            std::process::exit(1);
        }
    };
    serve(shared, listener);
}

/// The bridge's pipes to a real terminal. Closing its input (including when the bridge dies) ends the
/// terminal's process group. Wait and signal share the same guard so a reaped pid is never signalled.
fn relay_pty(program: &str, args: &[String], cols: u16, rows: u16) -> io::Result<i32> {
    let (proc, agent, mut input, mut output, master) = sys::spawn_pty(program, args, None, cols, rows)?;
    let agent = Arc::new(agent);
    let ended = Arc::new(Mutex::new(false));
    let writing = agent.clone();
    let closed = ended.clone();
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut input);
        let finished = closed.lock().unwrap_or_else(|e| e.into_inner());
        if !*finished {
            writing.abandon();
        }
    });
    // Each read passed on as it comes: a terminal's paint seldom ends a line (a ConPTY's moves its cursor instead), and
    // stdout's own buffer holds what follows the last newline.
    let (relayed, done) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        loop {
            let n = match output.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            let mut stdout = io::stdout().lock();
            if stdout.write_all(&buf[..n]).and_then(|_| stdout.flush()).is_err() {
                break;
            }
        }
        let _ = relayed.send(());
    });
    let exit = agent.wait(proc, || {
        *ended.lock().unwrap_or_else(|e| e.into_inner()) = true;
        master.close_on_exit();
    });
    // What it wrote last let out before this process ends (something it started may hold the terminal open).
    let _ = done.recv_timeout(SETTLE);
    Ok(exit["code"].as_i64().unwrap_or(1) as i32)
}

/// `<cols>x<rows>`, neither of them 0.
fn pty_size(size: &str) -> Option<(u16, u16)> {
    let (c, r) = size.split_once('x')?;
    Some((c.parse::<u16>().ok()?, r.parse::<u16>().ok()?)).filter(|&(c, r)| c > 0 && r > 0)
}

fn parse_args(raw: Vec<String>) -> Result<Args, String> {
    let (mut dir, mut id, mut cwd, mut linger, mut settle, mut pty) = (None, None, None, LINGER, SETTLE, None);
    let mut it = raw.into_iter();
    let mut command = Vec::new();
    while let Some(arg) = it.next() {
        let mut value = || it.next().ok_or_else(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--dir" => dir = Some(PathBuf::from(value()?)),
            "--id" => id = Some(value()?),
            "--cwd" => cwd = Some(PathBuf::from(value()?)),
            "--pty" => {
                let size = value()?;
                pty = Some(pty_size(&size).ok_or_else(|| format!("--pty needs <cols>x<rows>, not {size:?}"))?);
            }
            // Not for the station: lets tests see the cleanup without waiting a day.
            "--linger-ms" => linger = Duration::from_millis(value()?.parse().map_err(|_| "--linger-ms needs a number of ms")?),
            // Not for the station either: lets tests wait for the output's end however late it comes.
            "--settle-ms" => settle = Duration::from_millis(value()?.parse().map_err(|_| "--settle-ms needs a number of ms")?),
            "--" => {
                command = it.collect();
                break;
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    let dir = dir.ok_or("--dir is required")?;
    let id = id.ok_or("--id is required")?;
    if id.is_empty() || id.starts_with('.') || id.contains(['/', '\\']) {
        return Err(format!("bad id {id:?}"));
    }
    if command.is_empty() {
        return Err("no program given after --".into());
    }
    let program = command.remove(0);
    let dir = std::path::absolute(&dir).map_err(|e| format!("bad --dir: {e}"))?;
    Ok(Args { dir, id, cwd, linger, settle, pty, program, args: command })
}

/// Starts the agent and everything around it, says it is ready, and lets go of whoever started the runner.
fn start(args: &Args) -> Result<(Arc<Shared>, Listener), String> {
    sys::create_dir(&args.dir).map_err(|e| format!("cannot create {}: {e}", args.dir.display()))?;
    let base = |ext: &str| args.dir.join(format!("{}.{ext}", args.id));
    let sock = sys::socket_path(&args.dir, &args.id)?;
    let paths = Paths { sock, json: base("json"), out: base("out"), err: base("err") };
    if let Some(pid) = live_runner(&paths.json) {
        return Err(format!("{} is already kept by runner {pid}", args.id));
    }
    paths.remove();
    let started = (|| {
        let listener = Listener::bind(&paths.sock)?;
        let create = |path: &Path| {
            sys::create_file(OpenOptions::new().write(true).create(true).truncate(true)).open(path).map_err(|e| format!("cannot create {}: {e}", path.display()))
        };
        let (out, err) = (create(&paths.out)?, create(&paths.err)?);
        let open = |path: &Path| File::open(path).map_err(|e| format!("cannot open {}: {e}", path.display()));
        let files = [open(&paths.out)?, open(&paths.err)?];

        let started_at = now_ms();
        let (proc, agent, stdin, stdout, stderr, pty) = spawn(args).map_err(|e| format!("cannot start {}: {e}", args.program))?;
        let pid = agent.pid();
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let mut info = json!({
            "id": args.id,
            "runner": std::process::id(),
            "pid": pid,
            "pgid": pid,
            "startedAt": started_at,
            "program": args.program,
            "args": args.args,
            "socket": text(&paths.sock),
            "out": text(&paths.out),
            "err": text(&paths.err),
            // It gives back stdout's disk only up to what the station keeps (an ack's `keep`).
            "keeps": true,
            // A terminal (`--pty`): stdout is all it writes, `resize` and `screen` are asked of it.
            "pty": pty.is_some(),
        });
        if let Some((cols, rows)) = args.pty {
            info["cols"] = json!(cols);
            info["rows"] = json!(rows);
        }
        if let Err(e) = write_atomic(&paths.json, &format!("{info}\n")) {
            agent.abandon();
            return Err(e);
        }

        let (stdin_tx, stdin_rx) = mpsc::channel();
        let shared = Arc::new(Shared {
            state: Mutex::new(State::default()),
            changed: Condvar::new(),
            agent,
            paths: paths.clone(),
            files,
            stdin: stdin_tx,
            linger: args.linger,
            settle: args.settle,
            pty,
        });
        std::thread::spawn(move || feed(stdin, stdin_rx));
        for (i, (pipe, file)) in [(stdout, out), (stderr, err)].into_iter().enumerate() {
            let shared = shared.clone();
            std::thread::spawn(move || pump(&shared, i, pipe, file));
        }
        let waiting = shared.clone();
        std::thread::spawn(move || wait_agent(&waiting, proc));

        let mut ready = info;
        ready["ready"] = json!(true);
        Ok((shared, listener, ready))
    })();
    let (shared, listener, ready) = started.inspect_err(|_| paths.remove())?;

    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "{ready}").and_then(|_| stdout.flush());
    drop(stdout);
    sys::detach_stdio();
    sys::ready();
    Ok((shared, listener))
}

type Spawned = (Proc, sys::Agent, Option<Box<dyn Write + Send>>, Box<dyn Read + Send>, Box<dyn Read + Send>, Option<Pty>);

/// The program, on pipes, or on a pseudo-terminal with the screen it starts with.
fn spawn(args: &Args) -> io::Result<Spawned> {
    let Some((cols, rows)) = args.pty else {
        let (proc, agent, stdin, stdout, stderr) = sys::spawn(&args.program, &args.args, args.cwd.as_deref())?;
        return Ok((proc, agent, stdin, stdout, stderr, None));
    };
    let screen = ghostty::Screen::new(cols, rows).map_err(io::Error::other)?;
    let (proc, agent, writer, reader, master) = sys::spawn_pty(&args.program, &args.args, args.cwd.as_deref(), cols, rows)?;
    let pty = Pty { master, screen: Mutex::new((screen, 0)) };
    Ok((proc, agent, Some(writer), reader, Box::new(io::empty()), Some(pty)))
}

/// How far a process's start as the system tells it may be past the `startedAt` it wrote then: clocks read two ways.
const STARTED_SLACK_MS: u64 = 60_000;

/// The pid of a runner still alive for this id, from the json it left.
fn live_runner(json: &Path) -> Option<i32> {
    let info: Value = serde_json::from_slice(&fs::read(json).ok()?).ok()?;
    let pid = info["runner"].as_i64()? as i32;
    // The pid alone is not the runner: one gone long ago left it to whatever came next (a svchost on the Windows
    // station, 2026-11-01, and its chat could not start while that ran). A process started after the runner said it had
    // started is another one.
    let started = info["startedAt"].as_u64().unwrap_or(u64::MAX).saturating_add(STARTED_SLACK_MS);
    let alive = pid as u32 != std::process::id() && sys::alive(pid) && sys::started_ms(pid).is_none_or(|at| at <= started);
    alive.then_some(pid)
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    let written = sys::create_file(OpenOptions::new().write(true).create(true).truncate(true))
        .open(&tmp)
        .and_then(|mut file| file.write_all(text.as_bytes()).and_then(|_| file.sync_all()))
        .and_then(|_| fs::rename(&tmp, path));
    written.map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("cannot write {}: {e}", path.display())
    })
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The station is done with it: the files go and the runner ends.
    fn finish(&self) -> ! {
        self.paths.remove();
        std::process::exit(0);
    }
}

/// Writes what the station sends to the agent's stdin, in order, off the connection's thread (an agent that is not
/// reading must not hold up a `signal`). `None` closes it.
fn feed(mut stdin: Option<Box<dyn Write + Send>>, rx: Receiver<Option<Vec<u8>>>) {
    for message in rx {
        match message {
            Some(bytes) => {
                if let Some(pipe) = stdin.as_mut()
                    && pipe.write_all(&bytes).is_err()
                {
                    stdin = None; // it went away; its exit says so
                }
            }
            None => stdin = None,
        }
    }
}

/// Copies one of the agent's output pipes into its file, telling the connection each time there is more.
fn pump(shared: &Shared, i: usize, mut pipe: Box<dyn Read + Send>, file: File) {
    let mut buf = vec![0u8; CHUNK];
    loop {
        let n = match pipe.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        // A terminal's screen is written what its file is, under its own lock, so what it has been written and the
        // offset it says are one (`screen`).
        let mut screen = shared.pty.as_ref().filter(|_| i == 0).map(|pty| pty.screen.lock().unwrap_or_else(|e| e.into_inner()));
        // Written at the stream's length, so a failed write (disk full) leaves no gap: what is lost is lost whole,
        // and offsets stay those of the file.
        let at = shared.lock().len[i];
        if sys::write_all_at(&file, &buf[..n], at).is_ok() {
            let len = {
                let mut st = shared.lock();
                if i == 0 {
                    st.out_ring.append(at, &buf[..n]);
                }
                st.len[i] += n as u64;
                st.len[i]
            };
            if let Some(screen) = screen.as_mut() {
                screen.0.write(&buf[..n]);
                screen.1 = len;
            }
            shared.changed.notify_all();
        }
    }
    shared.lock().eof[i] = true;
    shared.changed.notify_all();
}

/// Waits for the agent to exit, lets its output end, then for a `done`; cleans up by itself after the linger.
fn wait_agent(shared: &Shared, proc: Proc) {
    let exit = shared.agent.wait(proc, || {
        shared.lock().exiting = true;
        if let Some(pty) = &shared.pty {
            pty.master.close_on_exit();
        }
    });

    let mut st = shared.lock();
    st.exit = Some(exit);
    let settle_by = Instant::now() + shared.settle;
    while !(st.eof[0] && st.eof[1]) {
        let left = settle_by.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        st = shared.changed.wait_timeout(st, left).unwrap_or_else(|e| e.into_inner()).0;
    }
    st.settled = true;
    shared.changed.notify_all();
    if st.done {
        shared.finish();
    }
    let linger_until = Instant::now() + shared.linger;
    loop {
        let left = linger_until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            shared.finish();
        }
        st = shared.changed.wait_timeout(st, left).unwrap_or_else(|e| e.into_inner()).0;
    }
}

/// One connection at a time: a new one closes the one before.
fn serve(shared: Arc<Shared>, listener: Listener) {
    loop {
        let stream = match listener.accept() {
            Ok(stream) => stream,
            Err(_) => {
                std::thread::sleep(Duration::from_millis(100)); // out of descriptors, say: not a spin
                continue;
            }
        };
        let conn = {
            let mut st = shared.lock();
            if let Some(old) = st.current.take() {
                old.shutdown();
            }
            st.conn += 1;
            st.push = None;
            st.current = stream.try_clone().ok();
            shared.changed.notify_all();
            st.conn
        };
        let shared = shared.clone();
        std::thread::spawn(move || connection(&shared, stream, conn));
    }
}

fn connection(shared: &Arc<Shared>, stream: Conn, conn: u64) {
    let Ok(writer) = stream.try_clone() else { return };
    let writer = Arc::new(Mutex::new(writer));
    {
        let (shared, writer) = (shared.clone(), writer.clone());
        std::thread::spawn(move || push(&shared, conn, &writer));
    }
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if shared.lock().conn != conn {
            break;
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        match handle(shared, conn, &line) {
            Ok(Next::Read) => {}
            Ok(Next::Reply(reply)) => {
                if send(&writer, &reply).is_err() {
                    break;
                }
            }
            Ok(Next::Leave) => break,
            Err(e) => {
                let _ = send(&writer, &json!({"op": "error", "error": e}));
            }
        }
    }
    let mut st = shared.lock();
    if st.conn == conn {
        st.conn += 1;
        st.push = None;
        st.current = None;
        shared.changed.notify_all();
    }
}

/// After a message: read on, or end the connection.
enum Next {
    Read,
    /// What was asked, said back on this connection.
    Reply(Value),
    Leave,
}

/// `conn`: the connection it came on. What changes where a station stands (an attach, an ack) is taken only from the
/// current one, looked at under the same lock it is applied under: one replaced between reading a message and handling
/// it would otherwise move the ack (and what is kept, and given back) of the station after it.
fn handle(shared: &Shared, conn: u64, line: &[u8]) -> Result<Next, String> {
    let message: Value = serde_json::from_slice(line).map_err(|e| format!("bad message: {e}"))?;
    match message["op"].as_str().ok_or("message has no op")? {
        "attach" => {
            let mut st = shared.lock();
            if st.conn != conn {
                return Ok(Next::Leave);
            }
            st.epoch += 1;
            st.push = Some(Push { epoch: st.epoch, at: st.acked, keep: st.keep, exit_sent: false, said: false });
            // A station that attaches wants it again.
            st.done = false;
            shared.changed.notify_all();
        }
        "ack" => {
            let mut st = shared.lock();
            if st.conn != conn {
                return Ok(Next::Leave);
            }
            let mut acked = st.acked;
            for (i, stream) in STREAMS.iter().enumerate() {
                let Some(n) = message.get(*stream) else { continue };
                let n = n.as_u64().ok_or_else(|| format!("ack: {stream} is not a byte offset"))?;
                if n > st.len[i] {
                    return Err(format!("ack: {stream} {n} is past the {} bytes there are", st.len[i]));
                }
                acked[i] = acked[i].max(n);
            }
            st.acked = acked;
            // Of stdout, the station keeps what it reads again after a crash (from `keep` on: where the earliest turn
            // still running began); without it, all that was acknowledged may go.
            let keep = match message.get("keep") {
                Some(n) => Some(n.as_u64().ok_or("ack: keep is not a byte offset")?),
                None => None,
            };
            st.keep = keep;
            for (i, path) in [&shared.paths.out, &shared.paths.err].into_iter().enumerate() {
                // What was acknowledged is never sent again: its blocks go, a whole block at a time.
                let bound = if i == 0 { keep.map_or(acked[i], |k| k.min(acked[i])) } else { acked[i] };
                let upto = bound - bound % (1024 * 1024);
                if upto >= st.punched[i] + PUNCH_EVERY && sys::punch(path, st.punched[i], upto - st.punched[i]).is_ok() {
                    st.punched[i] = upto;
                }
            }
        }
        "write" => {
            let data = message["data"].as_str().ok_or("write: no data")?;
            let bytes = B64.decode(data).map_err(|e| format!("write: data is not base64: {e}"))?;
            let _ = shared.stdin.send(Some(bytes));
        }
        // A terminal's new size: its program is told (SIGWINCH) and its screen is made that size.
        "resize" => {
            let size = |key: &str| message[key].as_u64().filter(|n| (1..=u16::MAX as u64).contains(n)).map(|n| n as u16).ok_or_else(|| format!("resize: no {key}"));
            let (cols, rows) = (size("cols")?, size("rows")?);
            let pty = shared.pty.as_ref().ok_or("resize: not a terminal")?;
            resize(pty, cols, rows)?;
        }
        // A terminal's screen as it is: VT that makes it again, its current size, and how much of stdout made it (`at`);
        // what is sent of stdout from `at` on goes on from it.
        "screen" => {
            let pty = shared.pty.as_ref().ok_or("screen: not a terminal")?;
            let (data, at, (cols, rows)) = screen(pty)?;
            return Ok(Next::Reply(json!({"op": "screen", "at": at, "cols": cols, "rows": rows, "data": B64.encode(data)})));
        }
        "close_stdin" => {
            let _ = shared.stdin.send(None);
        }
        "signal" => {
            let signal = match message["signal"].as_str() {
                Some("TERM") => Signal::Term,
                Some("KILL") => Signal::Kill,
                Some("INT") => Signal::Int,
                other => return Err(format!("signal: unknown signal {other:?}")),
            };
            let group = message["group"].as_bool().unwrap_or(false);
            // Held across the signal: the agent is not reaped meanwhile (see wait_agent).
            let st = shared.lock();
            shared.agent.signal(signal, group, st.exiting)?;
        }
        "done" => {
            let mut st = shared.lock();
            if st.exit.is_some() {
                shared.finish();
            }
            st.done = true;
        }
        // The station is letting go: what it sent before has been handled, and the connection ends, as a socket's
        // does once read to the end of a shutdown (a Windows pipe cannot be shut down one way).
        "leave" => return Ok(Next::Leave),
        other => return Err(format!("unknown op {other:?}")),
    }
    Ok(Next::Read)
}

fn resize(pty: &Pty, cols: u16, rows: u16) -> Result<(), String> {
    // The screen first, under its lock: output the program writes for its new size is written to a screen of that size.
    let mut screen = pty.screen.lock().unwrap_or_else(|e| e.into_inner());
    screen.0.resize(cols, rows);
    pty.master.resize(cols, rows).map_err(|e| format!("resize: {e}"))
}

fn screen(pty: &Pty) -> Result<(Vec<u8>, u64, (u16, u16)), String> {
    let screen = pty.screen.lock().unwrap_or_else(|e| e.into_inner());
    Ok((screen.0.snapshot()?, screen.1, screen.0.size()))
}

/// Sends the attached connection what it has not had: each stream from its cursor, in order, then the exit.
fn push(shared: &Shared, conn: u64, writer: &Mutex<Conn>) {
    enum Work {
        Said(Value),
        Out { i: usize, at: u64, n: usize, in_buf: bool },
        Exit(Value),
    }
    let mut buf = vec![0u8; CHUNK];
    // Turns between the streams, so a busy one does not hold the other back.
    let mut first = 0;
    loop {
        let (work, epoch) = {
            let mut st = shared.lock();
            loop {
                if st.conn != conn {
                    return;
                }
                if let Some(p) = &st.push {
                    if !p.said {
                        break (Work::Said(json!({"op": "attached", "out": p.at[0], "err": p.at[1], "keep": p.keep})), p.epoch);
                    }
                    let next = [first, 1 - first].into_iter().find(|&i| p.at[i] < st.len[i]);
                    if let Some(i) = next {
                        let n = (st.len[i] - p.at[i]).min(CHUNK as u64) as usize;
                        let in_buf = i == 0 && st.out_ring.copy_at(p.at[0], &mut buf[..n]);
                        break (Work::Out { i, at: p.at[i], n, in_buf }, p.epoch);
                    }
                    if st.settled && !p.exit_sent {
                        break (Work::Exit(st.exit.clone().unwrap()), p.epoch);
                    }
                }
                st = shared.changed.wait(st).unwrap_or_else(|e| e.into_inner());
            }
        };
        let sent = match &work {
            Work::Out { i, at, n, in_buf } => {
                first = 1 - i;
                if !*in_buf && sys::read_exact_at(&shared.files[*i], &mut buf[..*n], *at).is_err() {
                    return;
                }
                send(writer, &json!({"op": "out", "stream": STREAMS[*i], "at": at, "data": B64.encode(&buf[..*n])}))
            }
            Work::Said(said) | Work::Exit(said) => send(writer, said),
        };
        if sent.is_err() {
            return;
        }
        let mut st = shared.lock();
        if let Some(p) = st.push.as_mut().filter(|p| p.epoch == epoch) {
            match work {
                Work::Said(_) => p.said = true,
                Work::Out { i, at, n, .. } => p.at[i] = at + n as u64,
                Work::Exit(_) => p.exit_sent = true,
            }
        }
    }
}

fn send(writer: &Mutex<Conn>, message: &Value) -> io::Result<()> {
    let mut line = message.to_string();
    line.push('\n');
    writer.lock().unwrap_or_else(|e| e.into_inner()).write_all(line.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn out_ring_serves_live_window_across_wraps_and_falls_back_when_evicted() {
        let mut ring = OutRing::default();
        let mut dst = [0u8; 8];
        assert!(!ring.copy_at(0, &mut dst));

        ring.append(0, b"hello ");
        ring.append(6, b"world!");
        let mut got = [0u8; 12];
        assert!(ring.copy_at(0, &mut got));
        assert_eq!(&got, b"hello world!");

        // Advance across multiple OUT_WINDOW wrap boundaries.
        let mut offset = 12u64;
        let step = 40_000usize;
        for round in 0..10u8 {
            let chunk = vec![b'A' + round; step];
            ring.append(offset, &chunk);
            offset += step as u64;
        }
        // Bytes older than OUT_WINDOW were evicted -> caller falls back to disk read.
        assert!(!ring.copy_at(0, &mut dst));
        // The entire recent OUT_WINDOW is intact across the wrap point.
        let tail_start = offset - OUT_WINDOW as u64;
        let mut tail = vec![0u8; OUT_WINDOW];
        assert!(ring.copy_at(tail_start, &mut tail));
        assert_eq!(tail[0], b'A' + 3);
        assert_eq!(*tail.last().unwrap(), b'A' + 9);
    }

    #[test]
    fn out_ring_handles_single_write_larger_than_window() {
        let mut ring = OutRing::default();
        let big: Vec<u8> = (0..(OUT_WINDOW + 1024)).map(|i| (i & 0xFF) as u8).collect();
        ring.append(100, &big);
        let mut check = [0u8; 16];
        assert!(!ring.copy_at(100, &mut check));
        let start = 100 + 1024u64;
        let mut full = vec![0u8; OUT_WINDOW];
        assert!(ring.copy_at(start, &mut full));
        assert_eq!(&full[..], &big[1024..]);
    }

    #[test]
    fn paths_remove_deletes_json_sentinel_last() {
        let dir = std::env::temp_dir().join(format!("runner-paths-remove-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let paths = Paths {
            sock: dir.join("id.sock"),
            json: dir.join("id.json"),
            out: dir.join("id.out"),
            err: dir.join("id.err"),
        };
        let mut order = Vec::new();
        paths.remove_with(|p, is_socket| {
            order.push((p.file_name().unwrap().to_string_lossy().into_owned(), is_socket));
        });
        assert_eq!(
            order,
            vec![
                ("id.out".to_string(), false),
                ("id.err".to_string(), false),
                ("id.sock".to_string(), true),
                ("id.json".to_string(), false),
            ]
        );

        for p in [&paths.out, &paths.err, &paths.sock, &paths.json] {
            fs::write(p, b"x").unwrap();
        }
        paths.remove();
        for p in [&paths.out, &paths.err, &paths.json] {
            assert!(!p.exists(), "{} should be removed", p.display());
        }
        #[cfg(unix)]
        assert!(!paths.sock.exists(), "{} should be removed", paths.sock.display());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn unix_long_dir_uses_short_private_socket_and_cleans_up() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::{MetadataExt, symlink};
        use std::os::unix::net::UnixStream;

        assert_eq!(
            sys::sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sys::sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        // Short dir keeps <dir>/<id>.sock directly.
        let short_dir = PathBuf::from("/tmp/sf-short");
        let direct = sys::socket_path(&short_dir, "claude-c-1234567890").unwrap();
        assert_eq!(direct, short_dir.join("claude-c-1234567890.sock"));

        // Long dir (>104 bytes) + 32-hex key falls back to /tmp/sf-r-<euid>/<24hex>.sock.
        let base = std::env::temp_dir().join(format!("runner-long-sock-{}", std::process::id()));
        let long_dir = base
            .join("a_very_long_macos_var_folders_like_segment_0123456789abcdef")
            .join("run")
            .join("runners");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&long_dir).unwrap();
        let id = "claude-chat_c-0123456789abcdef0123456789abcdef";
        let raw_len = long_dir.join(format!("{id}.sock")).as_os_str().as_bytes().len();
        assert!(raw_len > 104, "test setup must exceed macOS SUN_LEN (104), got {raw_len}");

        let sock = sys::socket_path(&long_dir, id).unwrap();
        assert!(sock.as_os_str().as_bytes().len() < 96, "short socket must stay well under SUN_LEN: {}", sock.display());
        let parent = sock.parent().unwrap();
        let meta = fs::symlink_metadata(parent).unwrap();
        assert!(meta.file_type().is_dir());
        assert_eq!(meta.mode() & 0o777, 0o700);
        // SAFETY: geteuid has no preconditions.
        assert_eq!(meta.uid(), unsafe { libc::geteuid() });

        // Deterministic across repeated calls for the same (dir, id).
        assert_eq!(sock, sys::socket_path(&long_dir, id).unwrap());

        // Real bind + connect + remove works end-to-end.
        let _ = fs::remove_file(&sock);
        let listener = Listener::bind(&sock).unwrap();
        let _client = UnixStream::connect(&sock).unwrap();
        drop(listener);
        let paths = Paths {
            sock: sock.clone(),
            json: long_dir.join(format!("{id}.json")),
            out: long_dir.join(format!("{id}.out")),
            err: long_dir.join(format!("{id}.err")),
        };
        for p in [&paths.out, &paths.err, &paths.json] {
            fs::write(p, b"x").unwrap();
        }
        paths.remove();
        assert!(!sock.exists(), "short socket must be unlinked on Paths::remove");
        assert!(!paths.json.exists());

        // Symlink dir must be rejected by ensure_private_socket_dir (tested via helper path).
        let sym_target = base.join("real");
        let sym_link = base.join("link");
        fs::create_dir_all(&sym_target).unwrap();
        symlink(&sym_target, &sym_link).unwrap();
        let euid = unsafe { libc::geteuid() };
        assert!(sys::check_private_socket_dir(&sym_link, euid).is_err());

        let _ = fs::remove_dir_all(&base);
    }
}
