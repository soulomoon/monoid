#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <windows.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#include "../../../station/packages/host_shim/native/job_memory_fence.h"

wchar_t *hc_win_wide(const char *text);
wchar_t *hc_win_path(const char *path);
char *hc_win_utf8(const wchar_t *wide, int32_t *out_len);
int hc_win_errno(DWORD error);
int hc_win_kind(HANDLE h, int64_t *size, int64_t *mtime);
HANDLE hc_win_open_path(const char *path, DWORD access, DWORD disposition, DWORD flags, DWORD share);
int hc_win_write(HANDLE h, int64_t offset, const char *data, int32_t len, int truncate, int64_t *size);
int hc_path_mkdir(const char *path, int mode);
char *hc_random_hex(int32_t nbytes, int32_t *out_len);

// Pion's poller accepts Winsock sockets. Reuse its authenticated local socket pair
// and keep its Int descriptor contract for the two native pipes and the watcher.
extern int64_t pion_poll_wakeup_open(void *world);
extern int32_t pion_poll_wakeup_signal(void *world, int32_t fd);
extern int32_t pion_poll_wakeup_drain(void *world, int32_t fd);

static SOCKET hc_socket(int fd) { return (SOCKET)(uintptr_t)(uint32_t)fd; }

static int hc_pair(int *read_fd, int *write_fd) {
  int64_t pair = pion_poll_wakeup_open(NULL);
  if (pair < 0) return -1;
  int rd = (int)(pair >> 32), wr = (int)(uint32_t)pair;
  if (!SetHandleInformation((HANDLE)hc_socket(rd), HANDLE_FLAG_INHERIT, 0) ||
      !SetHandleInformation((HANDLE)hc_socket(wr), HANDLE_FLAG_INHERIT, 0)) {
    closesocket(hc_socket(rd));
    closesocket(hc_socket(wr));
    return -1;
  }
  *read_fd = rd;
  *write_fd = wr;
  return 0;
}

int hc_is_windows(void) { return 1; }

int hc_symlink(const char *target, const char *linkpath) {
  wchar_t *to = hc_win_wide(target), *link = hc_win_path(linkpath);
  if (!to || !link) { free(to); free(link); return -EINVAL; }
  DWORD attrs = GetFileAttributesW(to);
  DWORD flags = attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) ? SYMBOLIC_LINK_FLAG_DIRECTORY : 0;
  BOOL ok = CreateSymbolicLinkW(link, to, flags | SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE);
  if (!ok && GetLastError() == ERROR_INVALID_PARAMETER) ok = CreateSymbolicLinkW(link, to, flags);
  int rc = ok ? 0 : -hc_win_errno(GetLastError());
  free(link);
  free(to);
  return rc;
}

int hc_mkdir_p(const char *path) {
  wchar_t *wide = hc_win_path(path);
  if (!wide) return -EINVAL;
  wchar_t *start = wide + 7;
  if (wcsncmp(wide, L"\\\\?\\UNC\\", 8) == 0) {
    wchar_t *server = wcschr(wide + 8, L'\\');
    start = server ? wcschr(server + 1, L'\\') : NULL;
    if (start) ++start;
  }
  int rc = 0;
  for (wchar_t *p = start; p; ++p) {
    if (*p != L'\\' && *p != 0) continue;
    wchar_t saved = *p;
    *p = 0;
    if (!CreateDirectoryW(wide, NULL)) {
      DWORD error = GetLastError(), attrs = GetFileAttributesW(wide);
      if (attrs == INVALID_FILE_ATTRIBUTES || !(attrs & FILE_ATTRIBUTE_DIRECTORY)) rc = -hc_win_errno(error);
    }
    *p = saved;
    if (!saved || rc) break;
  }
  if (!start) {
    DWORD attrs = GetFileAttributesW(wide);
    if (attrs == INVALID_FILE_ATTRIBUTES || !(attrs & FILE_ATTRIBUTE_DIRECTORY)) rc = -ENOTDIR;
  }
  free(wide);
  return rc;
}

int hc_write_raw(const char *path, const char *data, int32_t len) {
  if (len < 0) return -EINVAL;
  HANDLE file = hc_win_open_path(path, GENERIC_WRITE, OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
  if (file == INVALID_HANDLE_VALUE) return -hc_win_errno(GetLastError());
  int result = hc_win_write(file, 0, data, len, 1, NULL);
  CloseHandle(file);
  return result;
}

typedef struct hc_watch {
  struct hc_watch *next;
  int rd, wr;
  HANDLE dir, stop, ready, thread;
  int armed;
} hc_watch;

static SRWLOCK hc_watch_lock = SRWLOCK_INIT;
static hc_watch *hc_watches;

static BOOL hc_wait_io(HANDLE file, OVERLAPPED *io, HANDLE stop, DWORD *bytes) {
  HANDLE waits[] = { stop, io->hEvent };
  if (WaitForMultipleObjects(2, waits, FALSE, INFINITE) == WAIT_OBJECT_0 + 1)
    return GetOverlappedResult(file, io, bytes, FALSE);
  CancelIoEx(file, io);
  GetOverlappedResult(file, io, bytes, TRUE);
  return FALSE;
}

static DWORD WINAPI hc_watch_loop(void *arg) {
  hc_watch *watch = arg;
  DWORD filter = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME |
      FILE_NOTIFY_CHANGE_ATTRIBUTES | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE;
  DWORD buf[8192];
  HANDLE event = CreateEventW(NULL, TRUE, FALSE, NULL);
  BOOL first = TRUE;
  for (;;) {
    OVERLAPPED io = { .hEvent = event };
    BOOL ok = event && ReadDirectoryChangesW(watch->dir, buf, sizeof(buf), FALSE, filter, NULL, &io, NULL);
    if (first) {
      watch->armed = ok;
      SetEvent(watch->ready);
      first = FALSE;
    }
    if (!ok) break;
    DWORD bytes = 0;
    if (!hc_wait_io(watch->dir, &io, watch->stop, &bytes)) {
      if (GetLastError() != ERROR_NOTIFY_ENUM_DIR || WaitForSingleObject(watch->stop, 0) == WAIT_OBJECT_0) break;
    }
    (void)pion_poll_wakeup_signal(NULL, watch->wr);
    ResetEvent(event);
  }
  if (event) CloseHandle(event);
  shutdown(hc_socket(watch->wr), SD_SEND);
  return 0;
}

static hc_watch **hc_find_watch(int fd) {
  hc_watch **p = &hc_watches;
  while (*p && (*p)->rd != fd) p = &(*p)->next;
  return p;
}

int hc_watch_open(void) {
  hc_watch *watch = calloc(1, sizeof(*watch));
  if (!watch) return -1;
  watch->dir = INVALID_HANDLE_VALUE;
  watch->stop = CreateEventW(NULL, TRUE, FALSE, NULL);
  watch->ready = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!watch->stop || !watch->ready || hc_pair(&watch->rd, &watch->wr)) {
    if (watch->stop) CloseHandle(watch->stop);
    if (watch->ready) CloseHandle(watch->ready);
    free(watch);
    return -1;
  }
  AcquireSRWLockExclusive(&hc_watch_lock);
  watch->next = hc_watches;
  hc_watches = watch;
  ReleaseSRWLockExclusive(&hc_watch_lock);
  return watch->rd;
}

int hc_watch_add(int fd, const char *path) {
  int result = -1;
  AcquireSRWLockExclusive(&hc_watch_lock);
  hc_watch *watch = *hc_find_watch(fd);
  if (watch && watch->dir == INVALID_HANDLE_VALUE) {
    watch->dir = hc_win_open_path(path, FILE_LIST_DIRECTORY, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED | FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
    if (watch->dir != INVALID_HANDLE_VALUE && hc_win_kind(watch->dir, NULL, NULL) == 2) {
      watch->thread = CreateThread(NULL, 0, hc_watch_loop, watch, 0, NULL);
      if (watch->thread && WaitForSingleObject(watch->ready, INFINITE) == WAIT_OBJECT_0 && watch->armed)
        result = fd;
    }
  }
  ReleaseSRWLockExclusive(&hc_watch_lock);
  return result;
}

int hc_watch_drain(int fd) {
  char buf[256];
  int n = 0, got;
  while ((got = recv(hc_socket(fd), buf, sizeof(buf), 0)) > 0) n += got;
  return n > 0 ? n : got == 0 || WSAGetLastError() != WSAEWOULDBLOCK ? -1 : 0;
}

int hc_watch_wait_readable(int fd, int timeout_ms) {
  WSAPOLLFD pfd;
  pfd.fd = hc_socket(fd);
  pfd.events = POLLRDNORM;
  pfd.revents = 0;
  int r = WSAPoll(&pfd, 1, timeout_ms);
  if (r < 0) return -1;
  if (r == 0) return 0;
  if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
  return (pfd.revents & POLLRDNORM) ? 1 : -1;
}

void hc_watch_close(int fd) {
  AcquireSRWLockExclusive(&hc_watch_lock);
  hc_watch **p = hc_find_watch(fd), *watch = *p;
  if (watch) *p = watch->next;
  ReleaseSRWLockExclusive(&hc_watch_lock);
  if (!watch) return;
  SetEvent(watch->stop);
  if (watch->thread) {
    WaitForSingleObject(watch->thread, INFINITE);
    CloseHandle(watch->thread);
  }
  if (watch->dir != INVALID_HANDLE_VALUE) CloseHandle(watch->dir);
  CloseHandle(watch->stop);
  CloseHandle(watch->ready);
  closesocket(hc_socket(watch->rd));
  closesocket(hc_socket(watch->wr));
  free(watch);
}

typedef struct hc_bridge {
  struct hc_bridge *next;
  int fd, worker_fd;
  HANDLE in, out, stop, sender, receiver, child, job, reaper;
  HPCON console;
  SRWLOCK console_lock;
  DWORD pid;
} hc_bridge;

static SRWLOCK hc_bridge_lock = SRWLOCK_INIT;
static hc_bridge *hc_bridges;

static BOOL hc_pipe_io(hc_bridge *b, HANDLE h, HANDLE event, char *buf, DWORD len, DWORD *bytes, BOOL write) {
  if (WaitForSingleObject(b->stop, 0) == WAIT_OBJECT_0) return FALSE;
  OVERLAPPED io = { .hEvent = event };
  ResetEvent(event);
  BOOL ok = write ? WriteFile(h, buf, len, NULL, &io) : ReadFile(h, buf, len, NULL, &io);
  if (ok) return GetOverlappedResult(h, &io, bytes, FALSE);
  if (GetLastError() != ERROR_IO_PENDING) return FALSE;
  return hc_wait_io(h, &io, b->stop, bytes);
}

// Both directions use cancellable overlapped operations. In particular, a
// full TCP buffer must never leave a worker stuck in a synchronous send.
static BOOL hc_socket_io(hc_bridge *b, HANDLE event, char *buf, DWORD len, DWORD *bytes, BOOL write) {
  if (WaitForSingleObject(b->stop, 0) == WAIT_OBJECT_0) return FALSE;
  SOCKET socket = hc_socket(b->worker_fd);
  WSAOVERLAPPED io = { .hEvent = event };
  WSABUF data = { .len = len, .buf = buf };
  DWORD flags = 0;
  ResetEvent(event);
  int rc = write ? WSASend(socket, &data, 1, NULL, 0, &io, NULL)
                 : WSARecv(socket, &data, 1, NULL, &flags, &io, NULL);
  if (rc == 0) return WSAGetOverlappedResult(socket, &io, bytes, FALSE, &flags);
  if (WSAGetLastError() != WSA_IO_PENDING) return FALSE;
  HANDLE waits[] = { b->stop, event };
  if (WaitForMultipleObjects(2, waits, FALSE, INFINITE) == WAIT_OBJECT_0 + 1)
    return WSAGetOverlappedResult(socket, &io, bytes, FALSE, &flags);
  CancelIoEx((HANDLE)socket, &io);
  WSAGetOverlappedResult(socket, &io, bytes, TRUE, &flags);
  return FALSE;
}

static DWORD WINAPI hc_pipe_to_socket(void *arg) {
  hc_bridge *b = arg;
  HANDLE event = CreateEventW(NULL, TRUE, FALSE, NULL);
  char buf[8192];
  DWORD got;
  while (event && hc_pipe_io(b, b->out, event, buf, sizeof(buf), &got, FALSE) && got) {
    for (DWORD off = 0; off < got;) {
      DWORD n;
      if (!hc_socket_io(b, event, buf + off, got - off, &n, TRUE) || !n) goto done;
      off += n;
    }
  }
done:
  if (event) CloseHandle(event);
  // Disconnect the output pipe before joining a reaper that flushes ConPTY.
  if (b->out != b->in) CloseHandle(b->out);
  if (WaitForSingleObject(b->stop, 0) != WAIT_OBJECT_0)
    shutdown(hc_socket(b->worker_fd), SD_SEND);
  return 0;
}

static DWORD WINAPI hc_socket_to_pipe(void *arg) {
  hc_bridge *b = arg;
  HANDLE event = CreateEventW(NULL, TRUE, FALSE, NULL);
  char buf[8192];
  DWORD got;
  while (event && hc_socket_io(b, event, buf, sizeof(buf), &got, FALSE) && got) {
    for (DWORD off = 0; off < got;) {
      DWORD n;
      if (!hc_pipe_io(b, b->in, event, buf + off, got - off, &n, TRUE) || !n) goto done;
      off += n;
    }
  }
done:
  if (event) CloseHandle(event);
  if (WaitForSingleObject(b->stop, 0) != WAIT_OBJECT_0)
    shutdown(hc_socket(b->worker_fd), SD_RECEIVE);
  return 0;
}

static void hc_close_console(hc_bridge *b) {
  AcquireSRWLockExclusive(&b->console_lock);
  HPCON console = b->console;
  b->console = NULL;
  ReleaseSRWLockExclusive(&b->console_lock);
  if (console) ClosePseudoConsole(console);
}

static DWORD WINAPI hc_wait_child(void *arg) {
  hc_bridge *b = arg;
  WaitForSingleObject(b->child, INFINITE);
  TerminateJobObject(b->job, 1);
  hc_close_console(b);
  return 0;
}

static void hc_free_bridge(hc_bridge *b) {
  if (b->stop) SetEvent(b->stop);
  if (b->job) TerminateJobObject(b->job, 1);
  if (b->receiver) {
    WaitForSingleObject(b->receiver, INFINITE);
    CloseHandle(b->receiver);
  } else if (b->out && b->out != b->in) CloseHandle(b->out);
  if (b->sender) {
    WaitForSingleObject(b->sender, INFINITE);
    CloseHandle(b->sender);
  }
  if (b->reaper) {
    WaitForSingleObject(b->reaper, INFINITE);
    CloseHandle(b->reaper);
  }
  hc_close_console(b);
  if (b->in) CloseHandle(b->in);
  if (b->child) CloseHandle(b->child);
  if (b->job) CloseHandle(b->job);
  if (b->stop) CloseHandle(b->stop);
  if (b->fd >= 0) closesocket(hc_socket(b->fd));
  if (b->worker_fd >= 0) closesocket(hc_socket(b->worker_fd));
  free(b);
}

static hc_bridge *hc_new_bridge(void) {
  hc_bridge *b = calloc(1, sizeof(*b));
  if (b) {
    b->fd = b->worker_fd = -1;
    InitializeSRWLock(&b->console_lock);
  }
  return b;
}

static BOOL hc_start_bridge(hc_bridge *b) {
  b->stop = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!b->stop || hc_pair(&b->fd, &b->worker_fd)) return FALSE;
  b->receiver = CreateThread(NULL, 0, hc_pipe_to_socket, b, 0, NULL);
  b->sender = CreateThread(NULL, 0, hc_socket_to_pipe, b, 0, NULL);
  return b->receiver && b->sender;
}

static int hc_keep_bridge(hc_bridge *b) {
  AcquireSRWLockExclusive(&hc_bridge_lock);
  b->next = hc_bridges;
  hc_bridges = b;
  ReleaseSRWLockExclusive(&hc_bridge_lock);
  return b->fd;
}

int hc_terminal_close(int fd) {
  AcquireSRWLockExclusive(&hc_bridge_lock);
  hc_bridge **p = &hc_bridges;
  while (*p && (*p)->fd != fd) p = &(*p)->next;
  hc_bridge *b = *p;
  if (b) *p = b->next;
  ReleaseSRWLockExclusive(&hc_bridge_lock);
  if (!b) return -EBADF;
  hc_free_bridge(b);
  return 0;
}

static BOOL hc_overlapped_pipe(HANDLE *parent, HANDLE *console, BOOL input) {
  char *nonce = hc_random_hex(16, NULL);
  if (!nonce) return FALSE;
  wchar_t name[120];
  swprintf(name, sizeof(name) / sizeof(*name), L"\\\\.\\pipe\\stillfail-conpty-%hs", nonce);
  free(nonce);
  DWORD access = input ? PIPE_ACCESS_OUTBOUND : PIPE_ACCESS_INBOUND;
  HANDLE a = CreateNamedPipeW(name, access | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS, 1, 16384, 16384, 0, NULL);
  if (a == INVALID_HANDLE_VALUE) return FALSE;
  HANDLE b = CreateFileW(name, input ? GENERIC_READ : GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
  if (b == INVALID_HANDLE_VALUE) { CloseHandle(a); return FALSE; }
  // The local client may connect before ConnectNamedPipe runs.
  OVERLAPPED io = { 0 };
  if (!ConnectNamedPipe(a, &io) && GetLastError() != ERROR_PIPE_CONNECTED) {
    CancelIoEx(a, &io);
    DWORD ignored;
    GetOverlappedResult(a, &io, &ignored, TRUE);
    CloseHandle(b);
    CloseHandle(a);
    return FALSE;
  }
  *parent = a;
  *console = b;
  return TRUE;
}

static wchar_t *hc_runner_command_line(const char *const *argv, int32_t argc) {
  // CreateProcessW and the CRT share the 32,767 UTF-16 unit command line limit.
  const size_t cap = 32767;
  wchar_t *line = calloc(cap, sizeof(*line));
  if (!line) return NULL;
  size_t used = 0;
  for (int32_t i = 0; i < argc; ++i) {
    wchar_t *arg = hc_win_wide(argv[i]);
    if (!arg) { free(line); return NULL; }
    size_t len = wcslen(arg);
    if (len >= cap || used + len * 2 + 4 > cap) { free(arg); free(line); return NULL; }
    if (i) line[used++] = L' ';
    line[used++] = L'"';
    // Quotes and the closing delimiter require doubling preceding backslashes.
    for (const wchar_t *p = arg; ; ++p) {
      size_t slashes = 0;
      while (*p == L'\\') { ++slashes; ++p; }
      if (!*p || *p == L'"') slashes = slashes * 2 + (*p == L'"');
      while (slashes) { line[used++] = L'\\'; --slashes; }
      if (!*p) break;
      line[used++] = *p;
    }
    line[used++] = L'"';
    free(arg);
  }
  return line;
}

static int hc_runner_env_allowed(const wchar_t *entry) {
  const wchar_t *const omit[] = { L"STILLFAIL_MESH_FRONT=", L"STILLFAIL_RUNNER=", L"STILLFAIL_MESH_NATIVE=",
                                  L"STILLFAIL_LOCAL_ADMIN=", L"STILLFAIL_MB_READER=" };
  for (size_t i = 0; i < sizeof(omit) / sizeof(*omit); ++i) {
    if (_wcsnicmp(entry, omit[i], wcslen(omit[i])) == 0) return 0;
  }
  return 1;
}

static wchar_t *hc_runner_environment(void) {
  wchar_t *env = GetEnvironmentStringsW();
  if (!env) return NULL;
  size_t units = 1;
  for (const wchar_t *p = env; *p; p += wcslen(p) + 1) units += wcslen(p) + 1;
  wchar_t *clean = calloc(units + 1, sizeof(*clean));
  if (clean) {
    wchar_t *dst = clean;
    for (const wchar_t *p = env; *p; p += wcslen(p) + 1) {
      size_t len = wcslen(p) + 1;
      if (!hc_runner_env_allowed(p)) continue;
      wmemcpy(dst, p, len);
      dst += len;
    }
  }
  FreeEnvironmentStringsW(env);
  return clean;
}

static int hc_read_runner_ready(HANDLE pipe, char *buf, int cap, DWORD timeout) {
  HANDLE event = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!event) return -1;
  ULONGLONG deadline = GetTickCount64() + timeout;
  int len = 0, result = -1;
  while (len < cap) {
    ULONGLONG now = GetTickCount64();
    if (now >= deadline) break;
    OVERLAPPED io = { .hEvent = event };
    ResetEvent(event);
    if (!ReadFile(pipe, buf + len, (DWORD)(cap - len), NULL, &io)) {
      if (GetLastError() != ERROR_IO_PENDING) break;
      if (WaitForSingleObject(event, (DWORD)(deadline - now)) != WAIT_OBJECT_0) {
        DWORD ignored;
        CancelIoEx(pipe, &io);
        GetOverlappedResult(pipe, &io, &ignored, TRUE);
        break;
      }
    }
    DWORD got = 0;
    if (!GetOverlappedResult(pipe, &io, &got, FALSE) || got == 0) break;
    const char *nl = memchr(buf + len, '\n', got);
    if (nl) { result = (int)(nl - buf); break; }
    len += (int)got;
  }
  CloseHandle(event);
  return result;
}

void hc_runner_finish_win(int64_t process, int keep) {
  if (!process) return;
  HANDLE child = (HANDLE)(uintptr_t)process;
  if (!keep) TerminateProcess(child, 1);
  CloseHandle(child);
}

// The runner owns the terminal's lifetime. The station keeps only the ready
// pipe and an exact process handle until it can attach to that runner.
int hc_runner_start_win(const char *const *argv, int32_t argc, const char *cwd, char *buf, int32_t cap,
                        int64_t *out_process, int32_t *out_pid) {
  if (!argv || argc < 1 || !buf || cap <= 0 || !out_process || !out_pid) return -1;
  *out_process = 0;
  *out_pid = 0;
  wchar_t *program = hc_win_wide(argv[0]), *line = hc_runner_command_line(argv, argc);
  wchar_t *dir = cwd && *cwd ? hc_win_wide(cwd) : NULL, *env = hc_runner_environment();
  HANDLE reader = NULL, writer = NULL, nul = INVALID_HANDLE_VALUE;
  PPROC_THREAD_ATTRIBUTE_LIST attrs = NULL;
  BOOL attrs_ready = FALSE;
  PROCESS_INFORMATION child = { 0 };
  int result = -1;
  if (!program || !line || (cwd && *cwd && !dir) || !env || !hc_overlapped_pipe(&reader, &writer, FALSE)) goto done;
  SECURITY_ATTRIBUTES inherit = { .nLength = sizeof(inherit), .bInheritHandle = TRUE };
  nul = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit,
                    OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (nul == INVALID_HANDLE_VALUE || !SetHandleInformation(writer, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) goto done;
  HANDLE stdio[] = { nul, writer };
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &bytes);
  attrs = bytes ? malloc(bytes) : NULL;
  if (!attrs || !InitializeProcThreadAttributeList(attrs, 1, 0, &bytes)) goto done;
  attrs_ready = TRUE;
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, stdio, sizeof(stdio), NULL, NULL)) goto done;
  STARTUPINFOEXW startup = { .StartupInfo = { .cb = sizeof(startup), .dwFlags = STARTF_USESTDHANDLES,
      .hStdInput = nul, .hStdOutput = writer, .hStdError = nul }, .lpAttributeList = attrs };
  BOOL in_job = FALSE;
  if (!IsProcessInJob(GetCurrentProcess(), NULL, &in_job)) goto done;
  DWORD flags = DETACHED_PROCESS | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED;
  if (in_job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
    if (!QueryInformationJobObject(NULL, JobObjectExtendedLimitInformation, &limits, sizeof(limits), NULL) ||
        !(limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK))
      flags |= CREATE_BREAKAWAY_FROM_JOB;
  }
  if (!CreateProcessW(program, line, NULL, NULL, TRUE, flags, env, dir, &startup.StartupInfo, &child)) goto done;
  CloseHandle(writer);
  writer = NULL;
  // A nested job can still keep a child despite a successful breakaway.
  if (child.dwProcessId > INT32_MAX || !IsProcessInJob(child.hProcess, NULL, &in_job) ||
      in_job || ResumeThread(child.hThread) == (DWORD)-1) goto done;
  result = hc_read_runner_ready(reader, buf, cap, 10000);
  if (result > 0) {
    *out_process = (int64_t)(uintptr_t)child.hProcess;
    *out_pid = (int32_t)child.dwProcessId;
    child.hProcess = NULL;
  }

done:
  if (child.hProcess) hc_runner_finish_win((int64_t)(uintptr_t)child.hProcess, 0);
  if (child.hThread) CloseHandle(child.hThread);
  if (reader) CloseHandle(reader);
  if (writer) CloseHandle(writer);
  if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
  if (attrs_ready) DeleteProcThreadAttributeList(attrs);
  free(attrs);
  free(env);
  free(dir);
  free(line);
  free(program);
  return result;
}

char *hc_terminal_temp_win(int32_t *out_len) {
  wchar_t path[MAX_PATH + 2];
  DWORD len = GetTempPathW((DWORD)(sizeof(path) / sizeof(*path)), path);
  if (!len || len >= sizeof(path) / sizeof(*path))
    len = GetCurrentDirectoryW((DWORD)(sizeof(path) / sizeof(*path)), path);
  if (!len || len >= sizeof(path) / sizeof(*path)) return NULL;
  return hc_win_utf8(path, out_len);
}

static COORD hc_size(int cols, int rows) {
  COORD size = { (SHORT)(cols <= 0 || cols > 32767 ? 80 : cols),
                 (SHORT)(rows <= 0 || rows > 32767 ? 24 : rows) };
  return size;
}

int hc_pty_spawn(const char *cmd, const char *cwd, int cols, int rows, int *out_pid) {
  hc_bridge *b = hc_new_bridge();
  HANDLE console_in = NULL, console_out = NULL;
  wchar_t *wide_cmd = hc_win_wide(cmd ? cmd : ""), *dir = cwd && *cwd ? hc_win_wide(cwd) : NULL;
  wchar_t *line = NULL, *powershell = NULL;
  PPROC_THREAD_ATTRIBUTE_LIST attr = NULL;
  BOOL attr_ready = FALSE;
  PROCESS_INFORMATION p = { 0 };
  int fd = -EIO;
  if (!b || !wide_cmd || (cwd && *cwd && !dir)) goto done;
  const wchar_t *prefix = *wide_cmd ? L"powershell.exe -NoLogo -Command " : L"powershell.exe -NoLogo";
  size_t n = wcslen(prefix) + wcslen(wide_cmd) + 1;
  line = malloc(n * sizeof(*line));
  if (!line) goto done;
  swprintf(line, n, L"%ls%ls", prefix, wide_cmd);
  if (!hc_overlapped_pipe(&b->in, &console_in, TRUE) || !hc_overlapped_pipe(&b->out, &console_out, FALSE) ||
      FAILED(CreatePseudoConsole(hc_size(cols, rows), console_in, console_out, 0, &b->console))) goto done;
  CloseHandle(console_in);
  CloseHandle(console_out);
  console_in = console_out = NULL;

  b->job = CreateJobObjectW(NULL, NULL);
  // Fenced as the station's jobs are (job_memory_fence.h), the fence left off where the system refuses it.
  char fence_env[SF_JOB_MEMORY_ENV_CAP];
  if (!b->job || !sf_job_memory_fence(b->job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, sf_job_memory_env_of(NULL, fence_env)))
    goto done;
  SIZE_T attr_bytes = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &attr_bytes);
  attr = attr_bytes ? malloc(attr_bytes) : NULL;
  if (!attr || !InitializeProcThreadAttributeList(attr, 1, 0, &attr_bytes)) goto done;
  attr_ready = TRUE;
  if (!UpdateProcThreadAttribute(attr, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, b->console, sizeof(b->console),
                                 NULL, NULL)) goto done;
  STARTUPINFOEXW startup = {
    .StartupInfo = { .cb = sizeof(startup), .dwFlags = STARTF_USESTDHANDLES,
      .hStdInput = INVALID_HANDLE_VALUE, .hStdOutput = INVALID_HANDLE_VALUE, .hStdError = INVALID_HANDLE_VALUE },
    .lpAttributeList = attr
  };
  const UINT path_cap = 32768;
  powershell = malloc(path_cap * sizeof(*powershell));
  if (!powershell) goto done;
  const wchar_t shell_suffix[] = L"\\WindowsPowerShell\\v1.0\\powershell.exe";
  UINT sys = GetSystemDirectoryW(powershell, path_cap);
  if (!sys || sys + sizeof(shell_suffix) / sizeof(*shell_suffix) > path_cap) goto done;
  wcscpy(powershell + sys, shell_suffix);
  if (!CreateProcessW(powershell, line, NULL, NULL, FALSE,
                     EXTENDED_STARTUPINFO_PRESENT | CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED, NULL, dir,
                     &startup.StartupInfo, &p)) goto done;
  b->child = p.hProcess;
  b->pid = p.dwProcessId;
  // Assign before the first instruction, so no child can escape the job.
  if (p.dwProcessId > INT32_MAX || !AssignProcessToJobObject(b->job, b->child) ||
      !hc_start_bridge(b) || ResumeThread(p.hThread) == (DWORD)-1) {
    TerminateProcess(b->child, 1);
    goto done;
  }
  b->reaper = CreateThread(NULL, 0, hc_wait_child, b, 0, NULL);
  if (!b->reaper) goto done;
  if (out_pid) *out_pid = (int)b->pid;
  fd = hc_keep_bridge(b);

done:
  if (p.hThread) CloseHandle(p.hThread);
  if (attr_ready) DeleteProcThreadAttributeList(attr);
  free(attr);
  if (console_in) CloseHandle(console_in);
  if (console_out) CloseHandle(console_out);
  free(line);
  free(dir);
  free(wide_cmd);
  free(powershell);
  if (fd < 0 && b) hc_free_bridge(b);
  return fd;
}

int hc_pty_resize(int fd, int cols, int rows) {
  int result = -EBADF;
  AcquireSRWLockShared(&hc_bridge_lock);
  for (hc_bridge *b = hc_bridges; b; b = b->next) {
    if (b->fd != fd) continue;
    AcquireSRWLockShared(&b->console_lock);
    if (b->console) result = SUCCEEDED(ResizePseudoConsole(b->console, hc_size(cols, rows))) ? 0 : -EIO;
    ReleaseSRWLockShared(&b->console_lock);
    break;
  }
  ReleaseSRWLockShared(&hc_bridge_lock);
  return result;
}

int hc_pty_poll_exit(int pid, int *out_code) {
  int exited = 0;
  AcquireSRWLockShared(&hc_bridge_lock);
  for (hc_bridge *b = hc_bridges; pid > 0 && b; b = b->next) {
    if (b->pid != (DWORD)pid || !b->child) continue;
    DWORD code;
    if (WaitForSingleObject(b->child, 0) == WAIT_OBJECT_0 && GetExitCodeProcess(b->child, &code)) {
      if (out_code) *out_code = (int)code;
      exited = 1;
    }
    break;
  }
  ReleaseSRWLockShared(&hc_bridge_lock);
  return exited;
}

int hc_pty_kill_reap(int pid) {
  AcquireSRWLockShared(&hc_bridge_lock);
  for (hc_bridge *b = hc_bridges; pid > 0 && b; b = b->next) {
    if (b->pid == (DWORD)pid && b->job) { TerminateJobObject(b->job, 1); break; }
  }
  ReleaseSRWLockShared(&hc_bridge_lock);
  return 0;
}

static BOOL hc_same_user(HANDLE process) {
  HANDLE other = NULL, own = NULL;
  BYTE a[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE], b[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
  DWORD n;
  BOOL same = OpenProcessToken(process, TOKEN_QUERY, &other) &&
      OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &own) &&
      GetTokenInformation(other, TokenUser, a, sizeof(a), &n) &&
      GetTokenInformation(own, TokenUser, b, sizeof(b), &n) &&
      EqualSid(((TOKEN_USER *)a)->User.Sid, ((TOKEN_USER *)b)->User.Sid);
  if (other) CloseHandle(other);
  if (own) CloseHandle(own);
  return same;
}

int hc_runner_connect(const char *path, int runner_pid) {
  const wchar_t prefix[] = L"\\\\.\\pipe\\stillfail-runner-";
  wchar_t *wide = hc_win_wide(path);
  if (runner_pid <= 1 || !wide || wcsncmp(wide, prefix, wcslen(prefix)) != 0 || wcschr(wide + wcslen(prefix), L'\\')) {
    free(wide);
    return -1;
  }
  HANDLE pipe = CreateFileW(wide, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
      FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, NULL);
  free(wide);
  if (pipe == INVALID_HANDLE_VALUE) return -1;
  ULONG pid;
  HANDLE process = NULL;
  if (GetNamedPipeServerProcessId(pipe, &pid) && pid == (ULONG)runner_pid)
    process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  BOOL trusted = process && WaitForSingleObject(process, 0) == WAIT_TIMEOUT && hc_same_user(process);
  if (process) CloseHandle(process);
  if (!trusted) { CloseHandle(pipe); return -1; }
  hc_bridge *b = hc_new_bridge();
  if (!b) { CloseHandle(pipe); return -1; }
  b->in = b->out = pipe;
  if (!hc_start_bridge(b)) { hc_free_bridge(b); return -1; }
  return hc_keep_bridge(b);
}

int hc_pid_gone(int pid) {
  if (pid <= 1) return 1;
  HANDLE p = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)pid);
  if (!p) return GetLastError() == ERROR_INVALID_PARAMETER;
  int gone = WaitForSingleObject(p, 0) == WAIT_OBJECT_0;
  CloseHandle(p);
  return gone;
}

int hc_kill_runner_pg(int pid) {
  if (pid <= 1) return -1;
  HANDLE p = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
  if (!p) return -1;
  wchar_t image[1024];
  DWORD n = sizeof(image) / sizeof(*image);
  BOOL ok = hc_same_user(p) && QueryFullProcessImageNameW(p, 0, image, &n);
  if (ok) {
    wchar_t *base = wcsrchr(image, L'\\');
    ok = base && _wcsicmp(base + 1, L"stillfail-runner.exe") == 0 && TerminateProcess(p, 1);
  }
  CloseHandle(p);
  return ok ? 0 : -1;
}

char *hc_fd_read_nb(int fd, int32_t max_len, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (fd < 0 || max_len <= 0) return NULL;
  char *buf = malloc((size_t)max_len + 1);
  if (!buf) return NULL;
  int n = recv(hc_socket(fd), buf, max_len, 0);
  if (n < 0) {
    int error = WSAGetLastError();
    if (out_len) *out_len = error == WSAEWOULDBLOCK || error == WSAEINTR ? -11 : -EIO;
    free(buf);
    return NULL;
  }
  buf[n] = 0;
  if (out_len) *out_len = n;
  return buf;
}

int32_t hc_sock_write_nb(int fd, const char *data, int32_t len) {
  if (fd < 0 || (!data && len > 0)) return -EINVAL;
  if (len <= 0) return 0;
  int n = send(hc_socket(fd), data, len, 0);
  if (n >= 0) return n ? n : -EPIPE;
  int error = WSAGetLastError();
  return error == WSAEWOULDBLOCK || error == WSAEINTR ? -11 : -EIO;
}

int32_t hc_fd_write_nb(int fd, const char *data, int32_t len) { return hc_sock_write_nb(fd, data, len); }

int hc_runner_write(int fd, const char *data, int32_t len) {
  ULONGLONG deadline = GetTickCount64() + 2000;
  for (int32_t off = 0; off < len;) {
    int n = hc_sock_write_nb(fd, data + off, len - off);
    if (n == -11) {
      ULONGLONG now = GetTickCount64();
      WSAPOLLFD p = { .fd = hc_socket(fd), .events = POLLWRNORM };
      if (now >= deadline || WSAPoll(&p, 1, (int)(deadline - now)) <= 0 ||
          (p.revents & (POLLERR | POLLHUP | POLLNVAL))) return -1;
    } else if (n < 0) return -1;
    else off += n;
  }
  return 0;
}

// Winsock reports broken writes in its return value and never raises SIGPIPE.
void hc_ignore_sigpipe(void) {}

int64_t hc_wall_ms(void) {
  FILETIME t;
  GetSystemTimeAsFileTime(&t);
  uint64_t ticks = ((uint64_t)t.dwHighDateTime << 32) | t.dwLowDateTime;
  return (int64_t)(ticks / 10000) - INT64_C(11644473600000);
}

void hc_sleep_ms(int ms) { if (ms > 0) Sleep((DWORD)ms); }

char *hc_exe_dir(int32_t *out_len) {
  if (out_len) *out_len = 0;
  wchar_t *path = malloc(32768 * sizeof(*path));
  if (!path) return NULL;
  DWORD n = GetModuleFileNameW(NULL, path, 32768);
  wchar_t *slash = n && n < 32768 ? wcsrchr(path, L'\\') : NULL;
  char *result = NULL;
  if (slash) {
    *slash = 0;
    result = hc_win_utf8(path, out_len);
  }
  free(path);
  return result;
}
#else
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#include <pthread.h>
#include <sys/event.h>
#include <sys/resource.h>
#include <util.h>
#else
#include <pty.h>
#include <sys/inotify.h>
#endif
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

int hc_is_windows(void) { return 0; }
char *hc_terminal_temp_win(int32_t *out_len) { if (out_len) *out_len = 0; return NULL; }
void hc_runner_finish_win(int64_t process, int keep) { (void)process; (void)keep; }
int hc_runner_start_win(const char *const *argv, int32_t argc, const char *cwd, char *buf, int32_t cap,
                        int64_t *out_process, int32_t *out_pid) {
  (void)argv; (void)argc; (void)cwd; (void)buf; (void)cap; (void)out_process; (void)out_pid;
  return -ENOSYS;
}

// Only called on Windows; the Pion compiler still resolves the externs on POSIX.
int hc_win_drive_mask(void) { return 0; }
int hc_win_path_compare(const char *a, const char *b, int within) {
  size_t n = strlen(b);
  return strcmp(a, b) == 0 || (within && strncmp(a, b, n) == 0 && a[n] == '/');
}
int hc_win_valid_segment(const char *name) { return name && *name && !strchr(name, '/'); }
char *hc_win_path_key(const char *path, int32_t *out_len) {
  char *key = strdup(path);
  if (key && out_len) *out_len = (int32_t)strlen(key);
  return key;
}
int hc_path_is_absolute(const char *path) { return path && path[0] == '/'; }
int hc_terminal_close(int fd) { return fd < 0 || close(fd) == 0 ? 0 : -errno; }
void hc_watch_close(int fd) { if (fd >= 0) close(fd); }

// Opens a trusted canonical root directory as a pinned dirfd.
int hc_fs_open_root(const char *abs_path) {
  if (!abs_path || abs_path[0] != '/') return -EINVAL;
  int fd = open(abs_path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  return fd < 0 ? -errno : fd;
}

int hc_fs_close_root(int root_fd) {
  if (root_fd < 0) return 0;
  return close(root_fd) == 0 ? 0 : -errno;
}

// Returns realpath of an existing directory/file (used for canonical root pinning & overlap check).
char *hc_fs_realpath_raw(const char *path, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (!path || path[0] == '\0') return NULL;
  char *rp = realpath(path, NULL);
  if (!rp) return NULL;
  if (out_len) *out_len = (int32_t)strlen(rp);
  return rp;
}

// Component-by-component openat(O_NOFOLLOW) traversal starting strictly from a trusted root_fd.
static int hc_open_dir_chain_fd(int root_fd, const char *rel, int open_leaf_dir, int *out_dirfd, char *leaf_out, size_t leaf_cap) {
  if (root_fd < 0 || !rel) return -EINVAL;
  int dirfd = fcntl(root_fd, F_DUPFD_CLOEXEC, 3);
  if (dirfd < 0) return -errno;
  if (rel[0] == '\0') {
    if (open_leaf_dir) {
      *out_dirfd = dirfd;
      if (leaf_out && leaf_cap > 0) leaf_out[0] = '\0';
      return 0;
    }
    close(dirfd);
    return -EINVAL;
  }
  if (rel[0] == '/') {
    close(dirfd);
    return -EACCES;
  }
  const char *p = rel;
  while (*p != '\0') {
    const char *slash = strchr(p, '/');
    size_t seg_len = slash ? (size_t)(slash - p) : strlen(p);
    if (seg_len == 0 || seg_len >= NAME_MAX) {
      close(dirfd);
      return -EINVAL;
    }
    if ((seg_len == 1 && p[0] == '.') || (seg_len == 2 && p[0] == '.' && p[1] == '.')) {
      close(dirfd);
      return -EACCES;
    }
    char seg[NAME_MAX + 1];
    memcpy(seg, p, seg_len);
    seg[seg_len] = '\0';
    if (!slash && !open_leaf_dir) {
      if (!leaf_out || seg_len + 1 > leaf_cap) {
        close(dirfd);
        return -ENAMETOOLONG;
      }
      memcpy(leaf_out, seg, seg_len + 1);
      *out_dirfd = dirfd;
      return 0;
    }
    int next = openat(dirfd, seg, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    close(dirfd);
    if (next < 0) return -errno;
    dirfd = next;
    if (!slash) {
      *out_dirfd = dirfd;
      if (leaf_out && leaf_cap > 0) leaf_out[0] = '\0';
      return 0;
    }
    p = slash + 1;
    if (*p == '\0') {
      close(dirfd);
      return -EINVAL;
    }
  }
  *out_dirfd = dirfd;
  if (leaf_out && leaf_cap > 0) leaf_out[0] = '\0';
  return 0;
}

int hc_fs_stat(int root_fd, const char *rel, int64_t *out_size, int64_t *out_mtime_ms) {
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc;
  struct stat st;
  if (!rel || rel[0] == '\0') {
    rc = hc_open_dir_chain_fd(root_fd, "", 1, &dirfd, NULL, 0);
    if (rc < 0) return rc;
    if (fstat(dirfd, &st) < 0) {
      int e = -errno;
      close(dirfd);
      return e;
    }
    close(dirfd);
  } else {
    rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
    if (rc < 0) return rc;
    if (fstatat(dirfd, leaf, &st, AT_SYMLINK_NOFOLLOW) < 0) {
      int e = -errno;
      close(dirfd);
      return e;
    }
    close(dirfd);
  }
  if (S_ISLNK(st.st_mode)) return -ELOOP;
  if (out_size) *out_size = S_ISDIR(st.st_mode) ? 0 : (int64_t)st.st_size;
#ifdef __APPLE__
  if (out_mtime_ms) *out_mtime_ms = (int64_t)st.st_mtimespec.tv_sec * 1000LL + (int64_t)(st.st_mtimespec.tv_nsec / 1000000L);
#else
  if (out_mtime_ms) *out_mtime_ms = (int64_t)st.st_mtim.tv_sec * 1000LL + (int64_t)(st.st_mtim.tv_nsec / 1000000L);
#endif
  if (S_ISDIR(st.st_mode)) return 2;
  if (S_ISREG(st.st_mode)) return 1;
  return -EACCES;
}

int hc_fs_mkdir(int root_fd, const char *rel) {
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
  if (rc < 0) return rc;
  int r = mkdirat(dirfd, leaf, 0755);
  int e = r < 0 ? -errno : 0;
  close(dirfd);
  return e;
}

int hc_fs_open_dir_under(int root_fd, const char *rel) {
  int dirfd = -1;
  int rc = hc_open_dir_chain_fd(root_fd, rel, 1, &dirfd, NULL, 0);
  if (rc < 0) return rc;
  return dirfd;
}

int hc_fs_unlink(int root_fd, const char *rel, int is_dir) {
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
  if (rc < 0) return rc;
  struct stat st;
  if (fstatat(dirfd, leaf, &st, AT_SYMLINK_NOFOLLOW) < 0) {
    int e = -errno;
    close(dirfd);
    return e;
  }
  if (S_ISLNK(st.st_mode)) {
    close(dirfd);
    return -ELOOP;
  }
  int flags = is_dir ? AT_REMOVEDIR : 0;
  int r = unlinkat(dirfd, leaf, flags);
  int e = r < 0 ? -errno : 0;
  close(dirfd);
  return e;
}

// One name in the root directory put in place of another there, atomically.
int hc_fs_rename(int root_fd, const char *from, const char *to) {
  if (!from || !to || strchr(from, '/') || strchr(to, '/')) return -EINVAL;
  return renameat(root_fd, from, root_fd, to) < 0 ? -errno : 0;
}

char *hc_fs_read_at(int root_fd, const char *rel, int64_t offset, int32_t length, int32_t *out_len, int64_t *out_total) {
  if (out_len) *out_len = 0;
  if (out_total) *out_total = 0;
  if (offset < 0 || length < 0) return NULL;
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
  if (rc < 0) return NULL;
  int fd = openat(dirfd, leaf, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  close(dirfd);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return NULL;
  }
  if (out_total) *out_total = (int64_t)st.st_size;
  int64_t avail = (int64_t)st.st_size - offset;
  if (avail < 0) avail = 0;
  int32_t want = (int64_t)length < avail ? length : (int32_t)avail;
  char *buf = (char *)malloc((size_t)want + 1);
  if (!buf) {
    close(fd);
    return NULL;
  }
  int32_t got = 0;
  while (got < want) {
    ssize_t n = pread(fd, buf + got, (size_t)(want - got), (off_t)(offset + got));
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      break;
    }
    got += (int32_t)n;
  }
  buf[got] = '\0';
  close(fd);
  if (out_len) *out_len = got;
  return buf;
}

int64_t hc_fs_write_at(int root_fd, const char *rel, int64_t offset, const char *data, int32_t len, int create_flag, int truncate_flag) {
  if (offset < 0 || len < 0) return -EINVAL;
  int dirfd = -1;
  char leaf[NAME_MAX + 1];
  int rc = hc_open_dir_chain_fd(root_fd, rel, 0, &dirfd, leaf, sizeof(leaf));
  if (rc < 0) return rc;
  int flags = O_RDWR | O_NOFOLLOW | O_CLOEXEC | (create_flag ? O_CREAT : 0);
  int fd = openat(dirfd, leaf, flags, 0644);
  close(dirfd);
  if (fd < 0) return -errno;
  struct stat st;
  if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -EACCES;
  }
  int32_t written = 0;
  while (written < len) {
    ssize_t n = pwrite(fd, data + written, (size_t)(len - written), (off_t)(offset + written));
    if (n < 0) {
      if (errno == EINTR) continue;
      int e = -errno;
      close(fd);
      return e;
    }
    written += (int32_t)n;
  }
  if (truncate_flag && ftruncate(fd, (off_t)(offset + written)) < 0) {
    int e = -errno;
    close(fd);
    return e;
  }
  if (fstat(fd, &st) < 0) {
    int e = -errno;
    close(fd);
    return e;
  }
  close(fd);
  return (int64_t)st.st_size;
}

char *hc_fs_list(int root_fd, const char *rel, int32_t *out_len) {
  if (out_len) *out_len = 0;
  int dirfd = -1;
  int rc = hc_open_dir_chain_fd(root_fd, rel ? rel : "", 1, &dirfd, NULL, 0);
  if (rc < 0) return NULL;
  DIR *d = fdopendir(dirfd);
  if (!d) {
    close(dirfd);
    return NULL;
  }
  size_t cap = 512, used = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) {
    closedir(d);
    return NULL;
  }
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    struct stat st;
    if (fstatat(dirfd, ent->d_name, &st, AT_SYMLINK_NOFOLLOW) < 0) continue;
    if (S_ISLNK(st.st_mode)) continue;
    char kind = S_ISDIR(st.st_mode) ? 'D' : (S_ISREG(st.st_mode) ? 'F' : 0);
    if (!kind) continue;
    char line[NAME_MAX + 64];
    int64_t sz = S_ISDIR(st.st_mode) ? 0 : (int64_t)st.st_size;
    int n = snprintf(line, sizeof(line), "%c\t%lld\t%s\n", kind, (long long)sz, ent->d_name);
    if (n <= 0) continue;
    while (used + (size_t)n + 1 > cap) {
      cap *= 2;
      char *nb = (char *)realloc(buf, cap);
      if (!nb) {
        free(buf);
        closedir(d);
        return NULL;
      }
      buf = nb;
    }
    memcpy(buf + used, line, (size_t)n);
    used += (size_t)n;
  }
  buf[used] = '\0';
  closedir(d);
  if (out_len) *out_len = (int32_t)used;
  return buf;
}

int hc_symlink(const char *target, const char *linkpath) {
  return symlink(target, linkpath) == 0 ? 0 : -errno;
}

int hc_mkdir_p(const char *path) {
  if (!path || path[0] == '\0') return -EINVAL;
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len >= sizeof(buf)) return -ENAMETOOLONG;
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i < len; i++) {
    if (buf[i] == '/') {
      buf[i] = '\0';
      if (mkdir(buf, 0755) < 0 && errno != EEXIST) return -errno;
      buf[i] = '/';
    }
  }
  if (mkdir(buf, 0755) < 0 && errno != EEXIST) return -errno;
  return 0;
}

int hc_write_raw(const char *path, const char *data, int32_t len) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (fd < 0) return -errno;
  int32_t done = 0;
  while (done < len) {
    ssize_t n = write(fd, data + done, (size_t)(len - done));
    if (n < 0) {
      if (errno == EINTR) continue;
      int e = -errno;
      close(fd);
      return e;
    }
    done += (int32_t)n;
  }
  close(fd);
  return 0;
}

#ifdef __APPLE__
typedef struct hc_watch_node {
  int rfd;
  int wfd;
  int kq;
  int *fds;
  int nfds;
  int cap;
  pthread_mutex_t mu;
  struct hc_watch_node *next;
} hc_watch_node_t;

static pthread_mutex_t g_hc_watch_mu = PTHREAD_MUTEX_INITIALIZER;
static hc_watch_node_t *g_hc_watches = NULL;

static void *hc_watch_thread(void *arg) {
  hc_watch_node_t *w = (hc_watch_node_t *)arg;
  struct kevent evs[16];
  for (;;) {
    int n = kevent(w->kq, NULL, 0, evs, 16, NULL);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    int closed = 0, changed = 0;
    for (int i = 0; i < n; ++i) {
      if (evs[i].filter == EVFILT_READ && (int)evs[i].ident == w->wfd) {
        if (evs[i].flags & (EV_EOF | EV_ERROR)) closed = 1;
      } else if (evs[i].filter == EVFILT_VNODE) {
        changed = 1;
      }
    }
    if (closed) break;
    if (changed) {
      unsigned char b = 1;
      ssize_t r = send(w->wfd, &b, 1, 0);
      (void)r;
    }
  }
  pthread_mutex_lock(&g_hc_watch_mu);
  hc_watch_node_t **pp = &g_hc_watches;
  while (*pp) {
    if (*pp == w) { *pp = w->next; break; }
    pp = &(*pp)->next;
  }
  pthread_mutex_unlock(&g_hc_watch_mu);
  pthread_mutex_lock(&w->mu);
  for (int i = 0; i < w->nfds; ++i) close(w->fds[i]);
  free(w->fds);
  pthread_mutex_unlock(&w->mu);
  pthread_mutex_destroy(&w->mu);
  close(w->wfd);
  close(w->kq);
  free(w);
  return NULL;
}

int hc_watch_open(void) {
  int sp[2];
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
  int kq = kqueue();
  if (kq < 0 || fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) {
    if (kq >= 0) close(kq);
    close(sp[0]); close(sp[1]);
    return -1;
  }
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)sp[1], EVFILT_READ, EV_ADD | EV_ENABLE, 0, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
    close(kq); close(sp[0]); close(sp[1]);
    return -1;
  }
  hc_watch_node_t *w = (hc_watch_node_t *)calloc(1, sizeof(*w));
  if (!w) { close(kq); close(sp[0]); close(sp[1]); return -1; }
  w->rfd = sp[0];
  w->wfd = sp[1];
  w->kq = kq;
  pthread_mutex_init(&w->mu, NULL);
  pthread_mutex_lock(&g_hc_watch_mu);
  w->next = g_hc_watches;
  g_hc_watches = w;
  pthread_mutex_unlock(&g_hc_watch_mu);
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_t th;
  int rc = pthread_create(&th, &attr, hc_watch_thread, w);
  pthread_attr_destroy(&attr);
  if (rc != 0) {
    pthread_mutex_lock(&g_hc_watch_mu);
    hc_watch_node_t **pp = &g_hc_watches;
    while (*pp) {
      if (*pp == w) { *pp = w->next; break; }
      pp = &(*pp)->next;
    }
    pthread_mutex_unlock(&g_hc_watch_mu);
    pthread_mutex_destroy(&w->mu);
    close(kq); close(sp[0]); close(sp[1]);
    free(w);
    return -1;
  }
  return sp[0];
}

int hc_watch_add(int ifd, const char *path) {
  int dfd = open(path, O_EVTONLY | O_CLOEXEC);
  if (dfd < 0) return -1;
  pthread_mutex_lock(&g_hc_watch_mu);
  hc_watch_node_t *w = g_hc_watches;
  while (w && w->rfd != ifd) w = w->next;
  if (!w) {
    pthread_mutex_unlock(&g_hc_watch_mu);
    close(dfd);
    return -1;
  }
  pthread_mutex_lock(&w->mu);
  if (w->nfds == w->cap) {
    int ncap = w->cap ? w->cap * 2 : 4;
    int *nf = (int *)realloc(w->fds, (size_t)ncap * sizeof(int));
    if (!nf) {
      pthread_mutex_unlock(&w->mu);
      pthread_mutex_unlock(&g_hc_watch_mu);
      close(dfd);
      return -1;
    }
    w->fds = nf;
    w->cap = ncap;
  }
  struct kevent ev;
  unsigned int fflags = NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE;
  EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, fflags, 0, NULL);
  if (kevent(w->kq, &ev, 1, NULL, 0, NULL) < 0) {
    pthread_mutex_unlock(&w->mu);
    pthread_mutex_unlock(&g_hc_watch_mu);
    close(dfd);
    return -1;
  }
  w->fds[w->nfds++] = dfd;
  pthread_mutex_unlock(&w->mu);
  pthread_mutex_unlock(&g_hc_watch_mu);
  return dfd;
}
#else
int hc_watch_open(void) {
  return inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
}

int hc_watch_add(int ifd, const char *path) {
  uint32_t mask = IN_CREATE | IN_DELETE | IN_MODIFY | IN_MOVED_FROM | IN_MOVED_TO | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF;
  return inotify_add_watch(ifd, path, mask);
}
#endif

int hc_watch_drain(int ifd) {
  char buf[4096];
  int total = 0;
  for (;;) {
    ssize_t n = read(ifd, buf, sizeof(buf));
    if (n <= 0) break;
    total += (int)n;
  }
  return total;
}

int hc_watch_wait_readable(int ifd, int timeout_ms) {
  struct timespec end;
  int has_deadline = timeout_ms > 0;
  if (has_deadline) {
    clock_gettime(CLOCK_MONOTONIC, &end);
    end.tv_sec += timeout_ms / 1000;
    end.tv_nsec += (long)(timeout_ms % 1000) * 1000000L;
    if (end.tv_nsec >= 1000000000L) {
      end.tv_sec += 1;
      end.tv_nsec -= 1000000000L;
    }
  }
  int wait_ms = timeout_ms;
  for (;;) {
    struct pollfd pfd;
    pfd.fd = ifd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int r = poll(&pfd, 1, wait_ms);
    if (r < 0) {
      if (errno == EINTR) {
        if (has_deadline) {
          struct timespec now;
          clock_gettime(CLOCK_MONOTONIC, &now);
          long long rem_ns = (long long)(end.tv_sec - now.tv_sec) * 1000000000LL +
                             (long long)(end.tv_nsec - now.tv_nsec);
          if (rem_ns <= 0) {
            wait_ms = 0;
          } else {
            long long rem_ms = (rem_ns + 999999LL) / 1000000LL;
            wait_ms = rem_ms > 2147483647LL ? 2147483647 : (int)rem_ms;
          }
        }
        continue;
      }
      return -1;
    }
    if (r == 0) return 0;
    if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
    return (pfd.revents & POLLIN) ? 1 : -1;
  }
}

#ifdef __APPLE__
extern int __getdirentries64(int fd, void *buf, size_t nbytes, off_t *basep);

// Async-signal-safe fail-closed FD closing after fork(): closes all fds >= 3 so descriptors
// opened concurrently before fcntl(FD_CLOEXEC) cannot leak into the PTY shell child.
// Refuses to exec (_exit(127)) if /dev/fd enumeration fails or cannot confirm full cleanup.
static void hc_close_fds_from_3(void) {
  for (int pass = 0; pass < 64; ++pass) {
    int dirfd = open("/dev/fd", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dirfd < 0) {
      struct rlimit rl;
      if (getrlimit(RLIMIT_NOFILE, &rl) != 0 || rl.rlim_cur == RLIM_INFINITY || rl.rlim_cur > 65536) {
        _exit(127);
      }
      for (int fd = 3; fd < (int)rl.rlim_cur; ++fd) {
        if (close(fd) < 0 && errno != EBADF && errno != EINTR) _exit(127);
      }
      return;
    }
    int to_close[256];
    int count = 0;
    char buf[4096];
    off_t base = 0;
    for (;;) {
      int n = __getdirentries64(dirfd, buf, sizeof(buf), &base);
      if (n < 0) {
        if (errno == EINTR) continue;
        close(dirfd);
        _exit(127);
      }
      if (n == 0) break;
      int off = 0;
      while (off < n) {
        struct dirent *de = (struct dirent *)(buf + off);
        if (de->d_reclen == 0 || off + de->d_reclen > n) {
          close(dirfd);
          _exit(127);
        }
        off += de->d_reclen;
        const char *s = de->d_name;
        if (s[0] < '0' || s[0] > '9') continue;
        int fd = 0;
        int ok = 1;
        for (; *s; ++s) {
          if (*s < '0' || *s > '9' || fd > 100000000) { ok = 0; break; }
          fd = fd * 10 + (*s - '0');
        }
        if (ok && fd >= 3 && fd != dirfd && count < 256) {
          to_close[count++] = fd;
        }
      }
      if (count >= 256) break;
    }
    close(dirfd);
    if (count == 0) return;
    for (int i = 0; i < count; ++i) {
      if (close(to_close[i]) < 0 && errno != EBADF && errno != EINTR) _exit(127);
    }
  }
  _exit(127);
}
#endif

int hc_pty_spawn(const char *cmd, const char *cwd, int cols, int rows, int *out_pid) {
  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)(cols > 0 ? cols : 80);
  ws.ws_row = (unsigned short)(rows > 0 ? rows : 24);
  int master = -1, slave = -1;
  if (openpty(&master, &slave, NULL, NULL, &ws) < 0) return -errno;
  fcntl(master, F_SETFD, FD_CLOEXEC);
  int flags = fcntl(master, F_GETFL, 0);
  if (flags >= 0) fcntl(master, F_SETFL, flags | O_NONBLOCK);
  pid_t pid = fork();
  if (pid < 0) {
    int e = -errno;
    close(master);
    close(slave);
    return e;
  }
  if (pid == 0) {
    close(master);
    setsid();
    ioctl(slave, TIOCSCTTY, 0);
    dup2(slave, 0);
    dup2(slave, 1);
    dup2(slave, 2);
    if (slave > 2) close(slave);
#ifdef __APPLE__
    hc_close_fds_from_3();
#endif
    if (cwd && cwd[0] != '\0') {
      if (chdir(cwd) != 0) _exit(126);
    }
    const char *sh = "/bin/sh";
    if (cmd && cmd[0] != '\0') {
      execl(sh, "sh", "-c", cmd, (char *)NULL);
    } else {
      execl(sh, "sh", (char *)NULL);
    }
    _exit(127);
  }
  close(slave);
  if (out_pid) *out_pid = (int)pid;
  return master;
}

int hc_pty_resize(int master_fd, int cols, int rows) {
  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;
  return ioctl(master_fd, TIOCSWINSZ, &ws) == 0 ? 0 : -errno;
}

int hc_pty_kill_reap(int pid) {
  if (pid <= 0) return 0;
  kill(-pid, SIGKILL);
  kill(pid, SIGKILL);
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) return -errno;
  return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

int hc_pty_poll_exit(int pid, int *out_code) {
  if (pid <= 0) return 0;
  int status = 0;
  pid_t r = waitpid(pid, &status, WNOHANG);
  if (r <= 0) return 0;
  if (out_code) *out_code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  return 1;
}

char *hc_fd_read_nb(int fd, int32_t max_len, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (max_len <= 0) return NULL;
  char *buf = (char *)malloc((size_t)max_len + 1);
  if (!buf) return NULL;
  ssize_t n = read(fd, buf, (size_t)max_len);
  if (n < 0) {
    int e = errno;
    free(buf);
    if (out_len) *out_len = (e == EAGAIN || e == EWOULDBLOCK) ? -11 : -e;
    return NULL;
  }
  buf[n] = '\0';
  if (out_len) *out_len = (int32_t)n;
  return buf;
}

int32_t hc_fd_write_nb(int fd, const char *data, int32_t len) {
  if (len <= 0) return 0;
#ifdef __APPLE__
  // macOS XNU PTYs have a 1024-byte TTYHOG input queue; filling it while an interactive
  // shell toggles ICANON triggers BSD PENDIN re-echo amplification and input drops.
  // Keep queued slave input bounded below 256 bytes using FIONREAD on PTY masters.
  // Return -12 (distinct from EAGAIN -11) so the reactor pauses EV_WRITE instead of spinning.
  struct winsize ws;
  if (ioctl(fd, TIOCGWINSZ, &ws) == 0) {
    int in_q = 0;
    if (ioctl(fd, FIONREAD, &in_q) == 0) {
      int room = 256 - in_q;
      if (room <= 0) return -12;
      if (len > room) len = room;
    }
  }
#endif
  ssize_t n = write(fd, data, (size_t)len);
  if (n < 0) {
    int e = errno;
    return (e == EAGAIN || e == EWOULDBLOCK) ? -11 : -e;
  }
  return (int32_t)n;
}

void hc_ignore_sigpipe(void) {
  signal(SIGPIPE, SIG_IGN);
}

int64_t hc_wall_ms(void) {
  struct timeval tv;
  if (gettimeofday(&tv, NULL) != 0) return 0;
  return (int64_t)tv.tv_sec * 1000LL + (int64_t)(tv.tv_usec / 1000);
}

void hc_sleep_ms(int ms) {
  if (ms <= 0) return;
  struct timespec ts;
  ts.tv_sec = ms / 1000;
  ts.tv_nsec = (long)(ms % 1000) * 1000000L;
  nanosleep(&ts, NULL);
}

int hc_runner_connect(const char *path, int runner_pid) {
  if (!path || path[0] == '\0') return -1;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  if (strlen(path) >= sizeof(addr.sun_path)) return -1;
  strcpy(addr.sun_path, path);
#ifdef __APPLE__
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int yes = 1;
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
  struct timeval tv = { .tv_sec = 2, .tv_usec = 0 };
  (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { close(fd); return -1; }
  if (runner_pid > 1) {
    pid_t peer_pid = 0;
    socklen_t pid_len = sizeof(peer_pid);
    uid_t peer_uid = (uid_t)-1;
    gid_t peer_gid = (gid_t)-1;
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &pid_len) < 0 ||
        getpeereid(fd, &peer_uid, &peer_gid) < 0 ||
        (int)peer_pid != runner_pid || peer_uid != geteuid()) {
      close(fd);
      return -1;
    }
  }
#else
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  struct timeval tv = { .tv_sec = 2, .tv_usec = 0 };
  (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { close(fd); return -1; }
  if (runner_pid > 1) {
    struct ucred peer;
    socklen_t len = sizeof(peer);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) < 0 ||
        peer.pid != runner_pid || peer.uid != geteuid()) {
      close(fd);
      return -1;
    }
  }
#endif
  int fl = fcntl(fd, F_GETFL, 0);
  if (fl >= 0) (void)fcntl(fd, F_SETFL, fl | O_NONBLOCK);
  return fd;
}

int hc_pid_gone(int pid) {
  if (pid <= 1) return 1;
  if (kill(pid, 0) < 0) return errno == ESRCH ? 1 : 0;
#ifndef __APPLE__
  char p[64];
  snprintf(p, sizeof(p), "/proc/%d/stat", pid);
  FILE *f = fopen(p, "r");
  if (!f) return errno == ENOENT ? 1 : 0;
  char buf[512];
  size_t n = fread(buf, 1, sizeof(buf) - 1, f);
  fclose(f);
  buf[n] = '\0';
  char *rp = strrchr(buf, ')');
  if (rp && rp[1] == ' ' && (rp[2] == 'Z' || rp[2] == 'X')) return 1;
#endif
  return 0;
}

int hc_kill_runner_pg(int pid) {
  if (pid <= 1) return -1;
  int r1 = kill(-pid, SIGKILL);
  int r2 = kill(pid, SIGKILL);
  return (r1 == 0 || r2 == 0) ? 0 : -1;
}

int32_t hc_sock_write_nb(int fd, const char *data, int32_t len) {
  if (fd < 0 || (!data && len > 0)) return -EINVAL;
  if (len <= 0) return 0;
#ifdef MSG_NOSIGNAL
  ssize_t n = send(fd, data, (size_t)len, MSG_NOSIGNAL);
#else
  ssize_t n = send(fd, data, (size_t)len, 0);
#endif
  if (n < 0) {
    int e = errno;
    if (e == EINTR) return -11;
    return (e == EAGAIN || e == EWOULDBLOCK) ? -11 : -e;
  }
  return n == 0 ? -EPIPE : (int32_t)n;
}

int hc_runner_write(int fd, const char *data, int32_t len) {
  if (fd < 0 || (!data && len > 0)) return -1;
  int32_t off = 0;
  while (off < len) {
#ifdef MSG_NOSIGNAL
    ssize_t n = send(fd, data + off, (size_t)(len - off), MSG_NOSIGNAL);
#else
    ssize_t n = send(fd, data + off, (size_t)(len - off), 0);
#endif
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) {
        struct pollfd pfd = { .fd = fd, .events = POLLOUT, .revents = 0 };
        int pr = poll(&pfd, 1, 2000);
        if (pr <= 0) return -1;
        continue;
      }
      return -1;
    }
    if (n == 0) return -1;
    off += (int32_t)n;
  }
  return 0;
}

char *hc_exe_dir(int32_t *out_len) {
  if (out_len) *out_len = 0;
  char buf[PATH_MAX];
#ifdef __APPLE__
  uint32_t sz = (uint32_t)sizeof(buf);
  if (_NSGetExecutablePath(buf, &sz) != 0) return NULL;
#else
  ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
  if (n <= 0) return NULL;
  buf[n] = '\0';
#endif
  char *slash = strrchr(buf, '/');
  if (!slash) return NULL;
  size_t dlen = (size_t)(slash - buf);
  if (dlen == 0) dlen = 1;
  char *res = (char *)malloc(dlen + 1);
  if (!res) return NULL;
  memcpy(res, buf, dlen);
  res[dlen] = '\0';
  if (out_len) *out_len = (int32_t)dlen;
  return res;
}
#endif
