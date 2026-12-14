// OS descriptors handed to the same readiness poller as TCP streams (Windows: Winsock sockets, below).
#ifndef _WIN32
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <pthread.h>
#include <stdatomic.h>
#include <sys/event.h>
#else
#ifdef __GLIBC__
#include <malloc.h>
#endif
#include <sys/inotify.h>
#include <sys/signalfd.h>
#include <sys/syscall.h>
#endif

#ifdef __APPLE__
static _Atomic int g_host_sig_wfd = -1;

static void host_sig_handler(int sig) {
  int saved = errno;
  int wfd = atomic_load_explicit(&g_host_sig_wfd, memory_order_relaxed);
  if (wfd >= 0) {
    unsigned char b = (unsigned char)sig;
    ssize_t r = write(wfd, &b, 1);
    (void)r;
  }
  errno = saved;
}

static int make_nb_socketpair(int sp[2]) {
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sp) < 0) return -1;
  int yes = 1;
  for (int i = 0; i < 2; ++i) {
    int fl = fcntl(sp[i], F_GETFL, 0);
    if (fcntl(sp[i], F_SETFD, FD_CLOEXEC) < 0 || fl < 0 || fcntl(sp[i], F_SETFL, fl | O_NONBLOCK) < 0) {
      close(sp[0]); close(sp[1]);
      return -1;
    }
    (void)setsockopt(sp[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
  }
  return 0;
}

typedef struct {
  int kq;
  int wfd;
  int extra_fd;
  int oneshot;
} host_kq_bridge_t;

static void *host_kq_thread(void *arg) {
  host_kq_bridge_t *b = (host_kq_bridge_t *)arg;
  struct kevent evs[8];
  for (;;) {
    int n = kevent(b->kq, NULL, 0, evs, 8, NULL);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    int closed = 0, triggered = 0;
    for (int i = 0; i < n; ++i) {
      if (evs[i].filter == EVFILT_READ && (int)evs[i].ident == b->wfd) {
        if (evs[i].flags & (EV_EOF | EV_ERROR)) closed = 1;
      } else {
        triggered = 1;
      }
    }
    if (closed) break;
    if (triggered) {
      unsigned char byte = 1;
      ssize_t r = send(b->wfd, &byte, 1, 0);
      (void)r;
      if (b->oneshot) break;
    }
  }
  if (b->extra_fd >= 0) close(b->extra_fd);
  close(b->wfd);
  close(b->kq);
  free(b);
  return NULL;
}

static int host_start_kq_bridge(int kq, int extra_fd, int oneshot) {
  int sp[2];
  if (make_nb_socketpair(sp) < 0) {
    if (extra_fd >= 0) close(extra_fd);
    close(kq);
    return -1;
  }
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)sp[1], EVFILT_READ, EV_ADD | EV_ENABLE, 0, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
    close(sp[0]); close(sp[1]);
    if (extra_fd >= 0) close(extra_fd);
    close(kq);
    return -1;
  }
  host_kq_bridge_t *b = (host_kq_bridge_t *)malloc(sizeof(*b));
  if (!b) {
    close(sp[0]); close(sp[1]);
    if (extra_fd >= 0) close(extra_fd);
    close(kq);
    return -1;
  }
  b->kq = kq;
  b->wfd = sp[1];
  b->extra_fd = extra_fd;
  b->oneshot = oneshot;
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_t th;
  int rc = pthread_create(&th, &attr, host_kq_thread, b);
  pthread_attr_destroy(&attr);
  if (rc != 0) {
    free(b);
    close(sp[0]); close(sp[1]);
    if (extra_fd >= 0) close(extra_fd);
    close(kq);
    return -1;
  }
  return sp[0];
}
#endif

int host_signal_fd(void) {
#ifdef __APPLE__
  int sp[2];
  if (make_nb_socketpair(sp) < 0) return -1;
  int prev = atomic_exchange_explicit(&g_host_sig_wfd, sp[1], memory_order_acq_rel);
  if (prev >= 0) close(prev);
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = host_sig_handler;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = SA_RESTART;
  if (sigaction(SIGTERM, &sa, NULL) < 0 || sigaction(SIGINT, &sa, NULL) < 0) {
    if (atomic_compare_exchange_strong(&g_host_sig_wfd, &sp[1], -1)) close(sp[1]);
    close(sp[0]);
    return -1;
  }
  return sp[0];
#else
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGTERM);
  sigaddset(&set, SIGINT);
  if (sigprocmask(SIG_BLOCK, &set, NULL) < 0) return -1;
  return signalfd(-1, &set, SFD_CLOEXEC | SFD_NONBLOCK);
#endif
}

int host_run_lock(const char *path) {
  int fd = open(path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) < 0) { int busy = errno == EWOULDBLOCK; close(fd); return busy ? -2 : -1; }
  return fd;
}

// Which file is at a path (not followed), -1 for none: its inode and when it was made, so a file of the same words a
// successor put there, on an inode this process's freed, is another.
long long host_file_id(const char *path) {
  struct stat st;
  if (lstat(path, &st) != 0) return -1;
#ifdef __APPLE__
  long long made = (long long)st.st_ctimespec.tv_sec * 1000000000LL + st.st_ctimespec.tv_nsec;
#else
  long long made = (long long)st.st_ctim.tv_sec * 1000000000LL + st.st_ctim.tv_nsec;
#endif
  return (long long)(((unsigned long long)st.st_ino * 1000003ULL) ^ (unsigned long long)made) & 0x7fffffffffffffffLL;
}

// Called only after obtaining the run directory lock.
int host_status_listener(const char *path) {
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  if (strlen(path) >= sizeof(addr.sun_path)) return -1;
  strcpy(addr.sun_path, path);
  struct stat st;
  if (lstat(path, &st) == 0 && (!S_ISSOCK(st.st_mode) || unlink(path) < 0)) return -1;
#ifdef __APPLE__
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
#else
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
#endif
  if (bind(fd, (void *)&addr, sizeof(addr)) < 0) { close(fd); return -1; }
  if (chmod(path, 0600) < 0 || listen(fd, 32) < 0) { close(fd); unlink(path); return -1; }
  return fd;
}

int host_is_loop_listener(int fd) {
  struct sockaddr_in addr;
  socklen_t size = sizeof(addr);
  if (getsockname(fd, (void *)&addr, &size) != 0 || addr.sin_family != AF_INET ||
      addr.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) return 0;
#ifdef __APPLE__
  struct socket_fdinfo si;
  return proc_pidfdinfo(getpid(), fd, PROC_PIDFDSOCKETINFO, &si, (int)sizeof(si)) == (int)sizeof(si) &&
         si.psi.soi_kind == SOCKINFO_TCP && si.psi.soi_proto.pri_tcp.tcpsi_state == TSI_S_LISTEN;
#else
  int listening = 0;
  socklen_t len = sizeof(listening);
  return getsockopt(fd, SOL_SOCKET, SO_ACCEPTCONN, &listening, &len) == 0 && listening;
#endif
}

int host_open_fds(void) {
#ifdef __APPLE__
  int cap = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, NULL, 0);
  if (cap <= 0) return -1;
  for (int attempt = 0; attempt < 4; ++attempt) {
    if (cap > 64 * 1024 * 1024) return -1;
    int alloc = cap + 16 * (int)sizeof(struct proc_fdinfo);
    void *buf = malloc((size_t)alloc);
    if (!buf) return -1;
    int got = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, buf, alloc);
    free(buf);
    if (got <= 0) return -1;
    if (got < alloc) return got / (int)sizeof(struct proc_fdinfo);
    cap = alloc * 2;
  }
  return -1;
#else
  DIR *dir = opendir("/proc/self/fd");
  if (!dir) return -1;
  int n = -1; // Exclude dir itself.
  struct dirent *e;
  while ((e = readdir(dir))) if (e->d_name[0] != '.') ++n;
  closedir(dir);
  return n;
#endif
}

int64_t host_pid_rss(int pid) {
  if (pid <= 0) return 0;
#ifdef __APPLE__
  struct proc_taskinfo ti;
  if (proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &ti, (int)sizeof(ti)) == (int)sizeof(ti)) {
    return (int64_t)ti.pti_resident_size;
  }
  struct rusage_info_v4 ru;
  memset(&ru, 0, sizeof(ru));
  if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&ru) == 0) {
    return (int64_t)ru.ri_phys_footprint;
  }
  return 0;
#else
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/statm", pid);
  FILE *f = fopen(path, "r");
  if (!f) return 0;
  long pages = 0;
  int ok = fscanf(f, "%*d %ld", &pages);
  fclose(f);
  return ok == 1 ? (int64_t)pages * sysconf(_SC_PAGESIZE) : 0;
#endif
}

int64_t host_rss_bytes(void) { return host_pid_rss(getpid()); }

// Register before inspecting hub.json or heap.answer so a rename cannot be lost.
int host_watch_dir(const char *path) {
#ifdef __APPLE__
  int dfd = open(path, O_EVTONLY | O_CLOEXEC);
  if (dfd < 0) return -1;
  int kq = kqueue();
  if (kq < 0) { close(dfd); return -1; }
  if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(dfd); close(kq); return -1; }
  struct kevent ev;
  unsigned int fflags = NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE;
  EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, fflags, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) { close(dfd); close(kq); return -1; }
  return host_start_kq_bridge(kq, dfd, 0);
#else
  int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
  if (fd < 0) return -1;
  if (inotify_add_watch(fd, path, IN_MOVED_TO | IN_CLOSE_WRITE | IN_DELETE) < 0) {
    close(fd);
    return -1;
  }
  return fd;
#endif
}



int host_owner_fd(int pid) {
  if (pid <= 0) return -1;
#ifdef __APPLE__
  int kq = kqueue();
  if (kq < 0) return -1;
  if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(kq); return -1; }
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
    int gone = errno == ESRCH;
    close(kq);
    if (!gone) return -1;
    int sp[2];
    if (make_nb_socketpair(sp) < 0) return -1;
    unsigned char byte = 1;
    ssize_t r = send(sp[1], &byte, 1, 0);
    (void)r;
    close(sp[1]);
    return sp[0];
  }
  return host_start_kq_bridge(kq, -1, 1);
#else
  return (int)syscall(SYS_pidfd_open, pid, 0);
#endif
}

// Whether `pid` is a running process this user may signal (hub.json's and station.json's owner).
int host_pid_alive(int pid) { return pid > 0 && kill(pid, 0) == 0; }

// The launcher's control pipe is Windows' (--launcher-pipe): Unix's launcher hands the channel down as a descriptor.
int host_launcher_pipe(const char *name) {
  (void)name;
  return -1;
}

int host_local_mode(void) { return (int)umask(0077); }

// Tune glibc malloc arena cap before worker threads spawn on Linux without mutating
// the process environment (so child processes never inherit MALLOC_ARENA_MAX).
// Respects an explicit non-empty MALLOC_ARENA_MAX; returns 1 when applied, 0 otherwise.
int32_t host_tune_allocator(int32_t arena_max) {
  if (arena_max <= 0) return 0;
  const char *env = getenv("MALLOC_ARENA_MAX");
  if (env && env[0] != '\0') return 0;
#if defined(__linux__) && defined(__GLIBC__) && defined(M_ARENA_MAX)
  return mallopt(M_ARENA_MAX, (int)arena_max) == 1 ? 1 : 0;
#else
  return 0;
#endif
}

int32_t host_set_env(const char *name, const char *value, int32_t set) {
  if (!name || !*name) return -1;
  if (!set) return unsetenv(name);
  return setenv(name, value ? value : "", 1);
}

// N1 used this path for an array of local admin events. Node writes a JSON
// object containing viewer-scoped mesh history there. Keep it for Node.
int host_move_admin_history(const char *old, const char *dest) {
  if (access(dest, F_OK) == 0) return 0;
  int fd = open(old, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  if (fd < 0) return errno == ENOENT ? 0 : -1;
  char first;
  ssize_t n = read(fd, &first, 1);
  close(fd);
  if (n < 0) return -1;
  return n == 1 && first == '[' ? rename(old, dest) : 0;
}

int host_exec_builder(const char *bin, const char *nul_args, int count) {
  if (!bin || !nul_args || count <= 0 || count > 128) return -1;
  char *argv[129];
  const char *p = nul_args;
  for (int i = 0; i < count; ++i) {
    argv[i] = (char *)p;
    p += strlen(p) + 1;
  }
  argv[count] = NULL;
  execv(bin, argv);
  return -1;
}

int host_touch_file(const char *path, int64_t mtime_ms) {
  if (!path || !*path) return -1;
  struct timeval tv[2];
  tv[0].tv_sec = (time_t)(mtime_ms / 1000);
  tv[0].tv_usec = (suseconds_t)((mtime_ms % 1000) * 1000);
  if (tv[0].tv_usec < 0) { tv[0].tv_sec -= 1; tv[0].tv_usec += 1000000; }
  tv[1] = tv[0];
  return utimes(path, tv) == 0 ? 0 : -1;
}

int host_proc_exe_basename(int pid, char *buf, int cap) {
  if (pid <= 0 || !buf || cap <= 1) return -1;
  char target[4096];
  ssize_t n = -1;
#ifdef __APPLE__
  n = (ssize_t)proc_pidpath(pid, target, (uint32_t)sizeof(target));
  if (n <= 0 || n >= (ssize_t)sizeof(target)) return -1;
  target[n] = '\0';
#else
  char proc_path[64];
  snprintf(proc_path, sizeof(proc_path), "/proc/%d/exe", pid);
  n = readlink(proc_path, target, sizeof(target) - 1);
  if (n <= 0) return -1;
  target[n] = '\0';
  static const char deleted_suffix[] = " (deleted)";
  size_t dlen = sizeof(deleted_suffix) - 1;
  if ((size_t)n > dlen && memcmp(target + n - dlen, deleted_suffix, dlen) == 0) {
    n -= (ssize_t)dlen;
    target[n] = '\0';
  }
#endif
  const char *slash = strrchr(target, '/');
  const char *base = slash ? slash + 1 : target;
  size_t blen = strlen(base);
  if (blen == 0 || (int)blen >= cap) return -1;
  memcpy(buf, base, blen);
  buf[blen] = '\0';
  return (int)blen;
}
#else
// Windows: every descriptor handed to the poller is a Winsock socket (pion_rt.c polls with WSAPoll and closes with
// closesocket), so what Unix gives as a signalfd, an inotify or kqueue descriptor, a pidfd or a locked directory is
// here one end of host_runtime's socket pair, the other end kept by a thread that writes a byte when the thing it
// waits on happens and lets go of what it holds once the poller's end is closed (FD_CLOSE on its own end).
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define PSAPI_VERSION 2
#include <winsock2.h>
#include <ws2tcpip.h>
#include <afunix.h>
#include <windows.h>
#include <io.h>
#include <psapi.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <wchar.h>

extern int host_socketpair(int *out_a, int *out_b, int nonblock);
extern void *host_owner_only_security(void);
extern int32_t sts_exec_replace(const char *program, const uint8_t *argv_nul, int64_t argv_len);

static SOCKET sock_of(int fd) { return (SOCKET)(uintptr_t)(unsigned)fd; }

static wchar_t *wide_of(const char *utf8) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *w = malloc((size_t)n * sizeof(wchar_t));
  if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, w, n) != n) { free(w); w = NULL; }
  return w;
}

static void say_byte(SOCKET s) {
  char b = 1;
  (void)send(s, &b, 1, 0);  // a full buffer already says it: the poller's end is readable
}

// The thread's side of a bridge: `mine` (the thread's end of the pair) told of its peer's close by `gone`.
typedef struct {
  SOCKET mine;
  WSAEVENT gone;
  HANDLE held;       // what is waited on (a process, a change notification) or held (a locked file); NULL: none
  int kind;          // BRIDGE_*
} bridge;

enum { BRIDGE_PROCESS, BRIDGE_CHANGES, BRIDGE_LOCK };

static void bridge_free(bridge *b) {
  if (b->kind == BRIDGE_CHANGES) FindCloseChangeNotification(b->held);
  else if (b->held) CloseHandle(b->held);  // a locked file's lock goes with its handle
  WSAEventSelect(b->mine, NULL, 0);
  WSACloseEvent(b->gone);
  closesocket(b->mine);
  free(b);
}

static DWORD WINAPI bridge_run(LPVOID arg) {
  bridge *b = arg;
  for (;;) {
    HANDLE waits[2] = { b->gone, b->held };
    DWORD n = b->kind == BRIDGE_LOCK ? 1 : 2;
    DWORD got = WaitForMultipleObjects(n, waits, FALSE, INFINITE);
    if (got == WAIT_OBJECT_0) {
      WSANETWORKEVENTS what;
      if (WSAEnumNetworkEvents(b->mine, b->gone, &what) != 0 || (what.lNetworkEvents & FD_CLOSE)) break;
      continue;
    }
    if (got != WAIT_OBJECT_0 + 1) break;
    say_byte(b->mine);
    if (b->kind == BRIDGE_PROCESS) {
      b->held = NULL;  // (said once; closed below)
      CloseHandle(waits[1]);
      // the poller's end stays readable until it is closed
      WaitForSingleObject(b->gone, INFINITE);
      break;
    }
    if (!FindNextChangeNotification(b->held)) break;
  }
  bridge_free(b);
  return 0;
}

// The poller's end of a new bridge over `held` (taken whatever comes of it); -1 when it could not be made.
static int bridge_start(HANDLE held, int kind) {
  int a = -1, t = -1;
  if (host_socketpair(&a, &t, 1) != 0) {
    if (kind == BRIDGE_CHANGES) FindCloseChangeNotification(held);
    else if (held) CloseHandle(held);
    return -1;
  }
  bridge *b = calloc(1, sizeof *b);
  WSAEVENT gone = WSACreateEvent();
  if (!b || gone == WSA_INVALID_EVENT || WSAEventSelect(sock_of(t), gone, FD_CLOSE) != 0) {
    if (gone != WSA_INVALID_EVENT) WSACloseEvent(gone);
    free(b);
    closesocket(sock_of(a));
    closesocket(sock_of(t));
    if (kind == BRIDGE_CHANGES) FindCloseChangeNotification(held);
    else if (held) CloseHandle(held);
    return -1;
  }
  *b = (bridge){ .mine = sock_of(t), .gone = gone, .held = held, .kind = kind };
  HANDLE th = CreateThread(NULL, 64 * 1024, bridge_run, b, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
  if (!th) {
    bridge_free(b);
    closesocket(sock_of(a));
    return -1;
  }
  CloseHandle(th);
  return a;
}

// ^C, ^Break, the console closing, the user logging off or the machine shutting down: the station stops (as the
// launcher's own on_ctrl and station_sys's win_ctrl_handler take them). Windows has no SIGTERM: the launcher asks a
// station to stop on its pipe.
static volatile LONG g_sig_socket = -1;

static BOOL WINAPI on_ctrl(DWORD kind) {
  (void)kind;
  LONG s = InterlockedCompareExchange(&g_sig_socket, -1, -1);
  if (s < 0) return FALSE;
  say_byte(sock_of((int)s));
  return TRUE;
}

int host_signal_fd(void) {
  int a = -1, t = -1;
  if (host_socketpair(&a, &t, 1) != 0) return -1;
  LONG prev = InterlockedExchange(&g_sig_socket, (LONG)t);
  if (prev >= 0) closesocket(sock_of((int)prev));
  if (!SetConsoleCtrlHandler(on_ctrl, TRUE)) {
    if (InterlockedCompareExchange(&g_sig_socket, -1, (LONG)t) == (LONG)t) closesocket(sock_of(t));
    closesocket(sock_of(a));
    return -1;
  }
  return a;
}

// The run directory's lock: Windows locks no directory, so a file of its own in it (`host.lock`, apart from the
// launcher's station.lock), held with LockFileEx for as long as the returned socket is open. -2 when another process
// holds it, -1 when it cannot be had.
int host_run_lock(const char *path) {
  size_t n = strlen(path);
  char *file = malloc(n + sizeof "\\host.lock");
  if (!file) return -1;
  memcpy(file, path, n);
  memcpy(file + n, "\\host.lock", sizeof "\\host.lock");
  wchar_t *w = wide_of(file);
  free(file);
  if (!w) return -1;
  // (not shared for deletion: held, it cannot be renamed or removed from under the lock; a file alone, never a
  // reparse point, as the handle itself says)
  HANDLE h = CreateFileW(w, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_ALWAYS,
                         FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  free(w);
  if (h == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_SHARING_VIOLATION ? -2 : -1;
  FILE_ATTRIBUTE_TAG_INFO tag;
  if (GetFileType(h) != FILE_TYPE_DISK || !GetFileInformationByHandleEx(h, FileAttributeTagInfo, &tag, sizeof tag) ||
      (tag.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))) {
    CloseHandle(h);
    return -1;
  }
  OVERLAPPED at = { 0 };
  if (!LockFileEx(h, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, MAXDWORD, MAXDWORD, &at)) {
    DWORD e = GetLastError();
    CloseHandle(h);
    return e == ERROR_LOCK_VIOLATION || e == ERROR_IO_PENDING ? -2 : -1;
  }
  return bridge_start(h, BRIDGE_LOCK);
}

// Which file is at a path (not followed), -1 for none: its file index and when it was made, so a file of the same
// words a successor put there, on an index this process's freed, is another.
long long host_file_id(const char *path) {
  wchar_t *w = wide_of(path);
  if (!w) return -1;
  HANDLE h = CreateFileW(w, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                         OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
  free(w);
  if (h == INVALID_HANDLE_VALUE) return -1;
  BY_HANDLE_FILE_INFORMATION info;
  int ok = GetFileInformationByHandle(h, &info);
  CloseHandle(h);
  if (!ok) return -1;
  unsigned long long index = ((unsigned long long)info.nFileIndexHigh << 32) | info.nFileIndexLow;
  unsigned long long made = ((unsigned long long)info.ftCreationTime.dwHighDateTime << 32) |
                            info.ftCreationTime.dwLowDateTime;
  return (long long)((index * 1000003ULL) ^ made) & 0x7fffffffffffffffLL;
}

// Whether `w` is a Unix socket's file (AF_UNIX makes a reparse point of its own tag).
static int is_unix_socket_file(const wchar_t *w) {
  WIN32_FIND_DATAW found;
  HANDLE f = FindFirstFileW(w, &found);
  if (f == INVALID_HANDLE_VALUE) return 0;
  FindClose(f);
  return (found.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) && found.dwReserved0 == IO_REPARSE_TAG_AF_UNIX;
}

// Called only after obtaining the run directory lock. The local status on an AF_UNIX socket (Windows 10 1803 and
// later, as `curl --unix-socket` reads it), its file this user's alone; one that is there and not a socket is kept.
int host_status_listener(const char *path) {
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.sun_family = AF_UNIX;
  if (strlen(path) >= sizeof(addr.sun_path)) return -1;
  strcpy(addr.sun_path, path);
  wchar_t *w = wide_of(path);
  if (!w) return -1;
  if (GetFileAttributesW(w) != INVALID_FILE_ATTRIBUTES && (!is_unix_socket_file(w) || !DeleteFileW(w))) {
    free(w);
    return -1;
  }
  SOCKET s = WSASocketW(AF_UNIX, SOCK_STREAM, 0, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
  if (s == INVALID_SOCKET || (uint64_t)s > 0x7FFFFFFFULL) {
    if (s != INVALID_SOCKET) closesocket(s);
    free(w);
    return -1;
  }
  int fd = (int)s;
  if (bind(s, (struct sockaddr *)&addr, (int)sizeof addr) != 0) { closesocket(s); free(w); return -1; }
  // (the socket's file is a reparse point of a tag nothing else follows: its DACL set on the point itself)
  void *sd = host_owner_only_security();
  HANDLE f = CreateFileW(w, WRITE_DAC | READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                         OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
  int ok = sd && f != INVALID_HANDLE_VALUE &&
           SetKernelObjectSecurity(f, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, sd) &&
           listen(s, 32) == 0;
  if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
  if (sd) LocalFree(sd);
  if (!ok) { closesocket(s); DeleteFileW(w); fd = -1; }
  free(w);
  return fd;
}

int host_is_loop_listener(int fd) {
  if (fd < 0) return 0;
  struct sockaddr_in addr;
  int size = (int)sizeof(addr);
  if (getsockname(sock_of(fd), (struct sockaddr *)&addr, &size) != 0 || addr.sin_family != AF_INET ||
      addr.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) return 0;
  BOOL listening = FALSE;
  int len = (int)sizeof(listening);
  return getsockopt(sock_of(fd), SOL_SOCKET, SO_ACCEPTCONN, (char *)&listening, &len) == 0 && listening;
}

// The handles this process holds (Windows' count of its open descriptors).
int host_open_fds(void) {
  DWORD n = 0;
  return GetProcessHandleCount(GetCurrentProcess(), &n) ? (int)n : -1;
}

int64_t host_pid_rss(int pid) {
  if (pid <= 0) return 0;
  HANDLE p = (DWORD)pid == GetCurrentProcessId() ? GetCurrentProcess()
                                                  : OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
  if (!p) return 0;
  PROCESS_MEMORY_COUNTERS pmc;
  memset(&pmc, 0, sizeof pmc);
  int64_t rss = K32GetProcessMemoryInfo(p, &pmc, sizeof pmc) ? (int64_t)pmc.WorkingSetSize : 0;
  if (p != GetCurrentProcess()) CloseHandle(p);
  return rss;
}

int64_t host_rss_bytes(void) { return host_pid_rss((int)GetCurrentProcessId()); }

// Register before inspecting hub.json or heap.answer so a rename cannot be lost: a name made, renamed or removed in
// the directory, or a file of it written.
int host_watch_dir(const char *path) {
  wchar_t *w = wide_of(path);
  if (!w) return -1;
  HANDLE change = FindFirstChangeNotificationW(w, FALSE, FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE |
                                                           FILE_NOTIFY_CHANGE_SIZE);
  free(w);
  if (change == INVALID_HANDLE_VALUE) return -1;
  return bridge_start(change, BRIDGE_CHANGES);
}



// `pid`'s end told: readable once it exited (at once when it is gone already). OpenProcess with SYNCHRONIZE waits on
// the process itself, never on a pid reused after it.
int host_owner_fd(int pid) {
  if (pid <= 0) return -1;
  HANDLE p = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)pid);
  if (!p) {
    if (GetLastError() != ERROR_INVALID_PARAMETER) return -1;  // (there, but not this user's to wait on)
    int a = -1, t = -1;
    if (host_socketpair(&a, &t, 1) != 0) return -1;
    say_byte(sock_of(t));
    closesocket(sock_of(t));
    return a;
  }
  return bridge_start(p, BRIDGE_PROCESS);
}

// The launcher's control channel (`--launcher-pipe`, run_windows.rs: `\\.\pipe\stillfail-launcher-<pid>-<n>`, only
// this user's to open), carried both ways to the poller's end of a socket pair by a thread of its own, so the channel
// is read and written as Unix's descriptor is (the same lines go both ways). The pipe ending (the launcher gone) ends
// the poller's end with it (read as ""); the poller's end closed lets go of the pipe. -1 when it cannot be opened.
typedef struct {
  HANDLE pipe;
  SOCKET mine;
  WSAEVENT said;     // the thread's end: FD_READ, FD_WRITE, FD_CLOSE
  HANDLE came;       // a read of the pipe done
  HANDLE went;       // a write to the pipe done
} pipe_link;

static void pipe_link_free(pipe_link *l) {
  if (l->pipe != INVALID_HANDLE_VALUE) CloseHandle(l->pipe);
  if (l->mine != INVALID_SOCKET) {
    WSAEventSelect(l->mine, NULL, 0);
    closesocket(l->mine);
  }
  if (l->said != WSA_INVALID_EVENT) WSACloseEvent(l->said);
  if (l->came) CloseHandle(l->came);
  if (l->went) CloseHandle(l->went);
  free(l);
}

// All of `n` bytes written to the pipe; 0 when it broke.
static int pipe_link_write(pipe_link *l, const char *p, DWORD n) {
  while (n > 0) {
    OVERLAPPED o;
    memset(&o, 0, sizeof o);
    o.hEvent = l->went;
    DWORD done = 0;
    if (!WriteFile(l->pipe, p, n, &done, &o) && GetLastError() != ERROR_IO_PENDING) return 0;
    if (!GetOverlappedResult(l->pipe, &o, &done, TRUE) || done == 0) return 0;
    p += done;
    n -= done;
  }
  return 1;
}

static DWORD WINAPI pipe_link_run(LPVOID arg) {
  pipe_link *l = arg;
  static const DWORD CAP = 65536;
  char *in = malloc(CAP), *out = malloc(CAP);
  DWORD in_len = 0, in_at = 0;
  OVERLAPPED rd;
  int reading = 0;
  if (!in || !out) goto done;
  for (;;) {
    // From the pipe, once what it gave before is all in the socket.
    if (!reading && in_at == in_len) {
      in_at = in_len = 0;
      memset(&rd, 0, sizeof rd);
      rd.hEvent = l->came;
      if (!ReadFile(l->pipe, in, CAP, NULL, &rd) && GetLastError() != ERROR_IO_PENDING) break;
      reading = 1;
    }
    HANDLE waits[2] = { l->said, l->came };
    DWORD got = WaitForMultipleObjects(reading ? 2 : 1, waits, FALSE, INFINITE);
    if (got == WAIT_OBJECT_0 + 1) {
      DWORD n = 0;
      reading = 0;
      if (!GetOverlappedResult(l->pipe, &rd, &n, FALSE) && GetLastError() != ERROR_MORE_DATA) break;
      if (n == 0) continue;
      in_len = n;
    } else if (got == WAIT_OBJECT_0) {
      WSANETWORKEVENTS what;
      if (WSAEnumNetworkEvents(l->mine, l->said, &what) != 0) break;
      if (what.lNetworkEvents & (FD_READ | FD_CLOSE)) {
        // To the pipe, all the poller wrote; its end closed lets the pipe go.
        int closed = 0;
        for (;;) {
          int n = recv(l->mine, out, (int)CAP, 0);
          if (n > 0) {
            if (!pipe_link_write(l, out, (DWORD)n)) { closed = 1; break; }
            continue;
          }
          if (n == 0 || WSAGetLastError() != WSAEWOULDBLOCK) closed = 1;
          break;
        }
        if (closed) break;
      }
    } else {
      break;
    }
    while (in_at < in_len) {
      int n = send(l->mine, in + in_at, (int)(in_len - in_at), 0);
      if (n > 0) { in_at += (DWORD)n; continue; }
      if (WSAGetLastError() == WSAEWOULDBLOCK) break;  // (FD_WRITE says when it can take more)
      goto done;
    }
  }
done:
  if (reading) {
    DWORD n = 0;
    CancelIoEx(l->pipe, &rd);
    (void)GetOverlappedResult(l->pipe, &rd, &n, TRUE);
  }
  free(in);
  free(out);
  pipe_link_free(l);
  return 0;
}

int host_launcher_pipe(const char *name) {
  if (!name || strncmp(name, "\\\\.\\pipe\\", 9) != 0) return -1;
  wchar_t *w = wide_of(name);
  if (!w) return -1;
  // (identification only: the launcher reads lines, it never acts as this process)
  HANDLE pipe = CreateFileW(w, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
                            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
  if (pipe == INVALID_HANDLE_VALUE && GetLastError() == ERROR_PIPE_BUSY && WaitNamedPipeW(w, 5000))
    pipe = CreateFileW(w, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
                       FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
  free(w);
  if (pipe == INVALID_HANDLE_VALUE) return -1;
  pipe_link *l = calloc(1, sizeof *l);
  if (!l) { CloseHandle(pipe); return -1; }
  *l = (pipe_link){ .pipe = pipe, .mine = INVALID_SOCKET, .said = WSA_INVALID_EVENT };
  int a = -1, t = -1;
  if (host_socketpair(&a, &t, 1) != 0) { pipe_link_free(l); return -1; }
  l->mine = sock_of(t);
  l->said = WSACreateEvent();
  l->came = CreateEventW(NULL, TRUE, FALSE, NULL);
  l->went = CreateEventW(NULL, TRUE, FALSE, NULL);
  HANDLE th = NULL;
  if (l->said != WSA_INVALID_EVENT && l->came && l->went &&
      WSAEventSelect(l->mine, l->said, FD_READ | FD_WRITE | FD_CLOSE) == 0)
    th = CreateThread(NULL, 64 * 1024, pipe_link_run, l, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
  if (!th) {
    pipe_link_free(l);
    closesocket(sock_of(a));
    return -1;
  }
  CloseHandle(th);
  return a;
}

// Whether `pid` is a running process (hub.json's and station.json's owner): one this user may open and that has not
// exited (GetExitCodeProcess's STILL_ACTIVE), as the launcher looks at a pid.
int host_pid_alive(int pid) {
  if (pid <= 0) return 0;
  // (SYNCHRONIZE to tell one that exited with 259, STILL_ACTIVE's own value, from one running; a process this user
  // may only query is taken by its exit code alone)
  int waitable = 1;
  HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)pid);
  if (!p && GetLastError() == ERROR_ACCESS_DENIED) {
    waitable = 0;
    p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
  }
  if (!p) return 0;
  DWORD code = 0;
  int alive = GetExitCodeProcess(p, &code) && code == STILL_ACTIVE;
  if (alive && waitable && WaitForSingleObject(p, 0) != WAIT_TIMEOUT) alive = 0;
  CloseHandle(p);
  return alive;
}

int host_local_mode(void) { return _umask(0077); }

// N1 used this path for an array of local admin events. Node writes a JSON
// object containing viewer-scoped mesh history there. Keep it for Node.
int host_move_admin_history(const char *old, const char *dest) {
  wchar_t *wo = wide_of(old), *wd = wide_of(dest);
  int rc = -1;
  if (!wo || !wd) goto done;
  if (GetFileAttributesW(wd) != INVALID_FILE_ATTRIBUTES) { rc = 0; goto done; }
  HANDLE h = CreateFileW(wo, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                         FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (h == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    rc = e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND ? 0 : -1;
    goto done;
  }
  char first = 0;
  DWORD n = 0;
  BOOL read = ReadFile(h, &first, 1, &n, NULL);
  CloseHandle(h);
  if (!read) goto done;
  rc = n == 1 && first == '[' ? (MoveFileExW(wo, wd, 0) ? 0 : -1) : 0;
done:
  free(wo);
  free(wd);
  return rc;
}

// Windows has no exec: the builder runs as this process's child in a job that ends with it, its exit code this
// process's (station_sys's sts_exec_replace). -1 only when it could not be started.
int host_exec_builder(const char *bin, const char *nul_args, int count) {
  if (!bin || !nul_args || count <= 0 || count > 128) return -1;
  const char *p = nul_args;
  for (int i = 0; i < count; ++i) p += strlen(p) + 1;
  int32_t code = sts_exec_replace(bin, (const uint8_t *)nul_args, (int64_t)(p - nul_args));
  if (code == 127 && GetFileAttributesA(bin) == INVALID_FILE_ATTRIBUTES) return -1;
  fflush(NULL);
  ExitProcess((UINT)code);
}

static int set_mtime(const char *path, int64_t ms) {
  if (!path || !*path) return -1;
  wchar_t *w = wide_of(path);
  if (!w) return -1;
  HANDLE h = CreateFileW(w, FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                         OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  free(w);
  if (h == INVALID_HANDLE_VALUE) return -1;
  // (100 ns ticks since 1601: the Unix epoch is 11644473600 s after it)
  unsigned long long ticks = (unsigned long long)(ms + 11644473600000LL) * 10000ULL;
  FILETIME t = { .dwLowDateTime = (DWORD)ticks, .dwHighDateTime = (DWORD)(ticks >> 32) };
  int ok = ms > -11644473600000LL && SetFileTime(h, NULL, &t, &t);
  CloseHandle(h);
  return ok ? 0 : -1;
}

int host_touch_file(const char *path, int64_t mtime_ms) { return set_mtime(path, mtime_ms); }

int host_proc_exe_basename(int pid, char *buf, int cap) {
  if (pid <= 0 || !buf || cap <= 1) return -1;
  HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
  if (!p) return -1;
  wchar_t target[32768];
  DWORD n = (DWORD)(sizeof target / sizeof target[0]);
  BOOL ok = QueryFullProcessImageNameW(p, 0, target, &n);
  CloseHandle(p);
  if (!ok || n == 0) return -1;
  const wchar_t *base = target;
  for (DWORD i = 0; i < n; ++i) if (target[i] == L'\\' || target[i] == L'/') base = target + i + 1;
  int len = WideCharToMultiByte(CP_UTF8, 0, base, -1, NULL, 0, NULL, NULL);
  if (len <= 1 || len > cap) return -1;
  if (WideCharToMultiByte(CP_UTF8, 0, base, -1, buf, cap, NULL, NULL) != len) return -1;
  return len - 1;
}

int32_t host_tune_allocator(int32_t arena_max) {
  (void)arena_max;
  return 0;
}

int32_t host_set_env(const char *name, const char *value, int32_t set) {
  if (!name || !*name) return -1;
  return _putenv_s(name, (set && value) ? value : "") == 0 ? 0 : -1;
}
#endif

extern int sqlite3_config(int, ...);
enum { SQLITE_CONFIG_MEMSTATUS = 9 };

// SQLite takes a global lock to count allocations across connections.
int32_t host_disable_sqlite_memstatus(void) {
  return sqlite3_config(SQLITE_CONFIG_MEMSTATUS, 0);
}
