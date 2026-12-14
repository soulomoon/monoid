// The narrow watches of the agents' home's directories the memory follows (memory_watch.pion, share/memory.ts
// `memoryFollowed`): a descriptor (a socket on Windows) readable once a name in the directory is made, removed, renamed
// or written.
#if defined(__linux__)
#include <sys/inotify.h>
#include <unistd.h>

int hu_memory_watch(const char *path) {
  int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
  if (fd < 0) return -1;
  if (inotify_add_watch(fd, path, IN_CREATE | IN_DELETE | IN_MOVED_TO | IN_MOVED_FROM | IN_CLOSE_WRITE | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF) < 0) {
    close(fd);
    return -1;
  }
  return fd;
}

int hu_memory_clear(int fd) {
  char events[4096];
  int total = 0;
  ssize_t n;
  while ((n = read(fd, events, sizeof events)) > 0) { total += (int)n; }
  return total;
}

void hu_memory_unwatch(int fd) { close(fd); }
#elif defined(__APPLE__)
#include <fcntl.h>
#include <pthread.h>
#include <sys/event.h>
#include <unistd.h>

// A kqueue of its own watching the directory: the kqueue's descriptor is readable while an event waits in it. The
// directory's descriptor is kept by the kqueue's, to be closed with it.
#define HU_WATCH_MOST 4096
static int hu_dir_of[HU_WATCH_MOST];
static pthread_mutex_t hu_lock = PTHREAD_MUTEX_INITIALIZER;

int hu_memory_watch(const char *path) {
  int dfd = open(path, O_EVTONLY | O_CLOEXEC);
  if (dfd < 0) return -1;
  int kq = kqueue();
  if (kq < 0 || kq >= HU_WATCH_MOST) { if (kq >= 0) close(kq); close(dfd); return -1; }
  fcntl(kq, F_SETFD, FD_CLOEXEC);
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) { close(dfd); close(kq); return -1; }
  pthread_mutex_lock(&hu_lock);
  hu_dir_of[kq] = dfd + 1;
  pthread_mutex_unlock(&hu_lock);
  return kq;
}

int hu_memory_clear(int fd) {
  struct kevent out[16];
  struct timespec zero = {0, 0};
  int total = 0;
  int n;
  while ((n = kevent(fd, NULL, 0, out, 16, &zero)) > 0) { total += n; }
  return total;
}

void hu_memory_unwatch(int fd) {
  if (fd < 0 || fd >= HU_WATCH_MOST) return;
  pthread_mutex_lock(&hu_lock);
  int dfd = hu_dir_of[fd] - 1;
  hu_dir_of[fd] = 0;
  pthread_mutex_unlock(&hu_lock);
  if (dfd >= 0) close(dfd);
  close(fd);
}
#elif defined(_WIN32)
// Windows (as libuv's fs.watch, which Node's station uses here): each directory's handle read by ReadDirectoryChangesW,
// all of them on one completion port whose one thread (started with the first watch, ended with the last) takes each
// read's end, writes a byte to that watch's socket pair and reads again. The poller waits on Winsock sockets alone,
// never a HANDLE (host_runtime's AGENTS.md), so what hu_memory_watch gives is the pair's other end. The directory is
// opened sharing read, write and delete, so it can still be written, removed or renamed; a read ending in error (the
// directory removed, its volume gone) closes the handle at once, so a removal is not held up waiting for it to be let
// go, and ends the pair: the poller's end reads end of file and hu_memory_clear says -1 (the watch to be made again).
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <windows.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern int host_socketpair(int *out_a, int *out_b, int nonblock);

typedef struct hu_watch {
  struct hu_watch *next;
  int rd, wr;           // the poller's end, the thread's
  HANDLE dir;
  HANDLE idle;          // set while closing once no read is left outstanding
  OVERLAPPED io;
  int reading, closing;
  DWORD buf[1024];      // (the names changed are not read: any change is told)
} hu_watch;

// hu_life: making and letting go of watches, the port and its thread; hu_lock (taken inside it, and by the thread):
// the list and each watch's reading and closing.
static SRWLOCK hu_life = SRWLOCK_INIT;
static SRWLOCK hu_lock = SRWLOCK_INIT;
static hu_watch *hu_watches;
static int hu_count;
static HANDLE hu_port, hu_thread;

static SOCKET hu_sock(int fd) { return (SOCKET)(uintptr_t)(unsigned)fd; }

static const DWORD HU_FILTER = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_ATTRIBUTES |
                               FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_CREATION;

// (under hu_lock)
static int hu_read(hu_watch *w) {
  memset(&w->io, 0, sizeof w->io);
  w->reading = ReadDirectoryChangesW(w->dir, w->buf, (DWORD)sizeof w->buf, FALSE, HU_FILTER, NULL, &w->io, NULL) ? 1 : 0;
  return w->reading;
}

// (under hu_lock) The directory no longer told: its handle let go, the poller's end reading end of file.
static void hu_end(hu_watch *w) {
  if (w->dir != INVALID_HANDLE_VALUE) CloseHandle(w->dir);
  w->dir = INVALID_HANDLE_VALUE;
  shutdown(hu_sock(w->wr), SD_SEND);
}

static DWORD WINAPI hu_run(LPVOID arg) {
  (void)arg;
  for (;;) {
    DWORD n = 0;
    ULONG_PTR key = 0;
    OVERLAPPED *o = NULL;
    BOOL ok = GetQueuedCompletionStatus(hu_port, &n, &key, &o, INFINITE);
    if (!o) break;  // the last watch let go (or the port gone)
    DWORD err = ok ? 0 : GetLastError();
    hu_watch *w = (hu_watch *)key;
    AcquireSRWLockExclusive(&hu_lock);
    w->reading = 0;
    if (w->closing) {
      SetEvent(w->idle);
    } else if (ok || err == ERROR_NOTIFY_ENUM_DIR) {  // (0 bytes: more changed than the buffer held, told all the same)
      char b = 1;
      (void)send(hu_sock(w->wr), &b, 1, 0);  // (a full pair is readable already)
      if (!hu_read(w)) hu_end(w);
    } else {
      hu_end(w);
    }
    ReleaseSRWLockExclusive(&hu_lock);
  }
  return 0;
}

// (under hu_life) The port's thread ended with the last watch.
static void hu_stop_port(void) {
  if (hu_count > 0 || !hu_port) return;
  if (hu_thread) {
    PostQueuedCompletionStatus(hu_port, 0, 0, NULL);
    WaitForSingleObject(hu_thread, INFINITE);
    CloseHandle(hu_thread);
    hu_thread = NULL;
  }
  CloseHandle(hu_port);
  hu_port = NULL;
}

static void hu_free(hu_watch *w) {
  if (w->dir != INVALID_HANDLE_VALUE) CloseHandle(w->dir);
  if (w->idle) CloseHandle(w->idle);
  if (w->rd >= 0) closesocket(hu_sock(w->rd));
  if (w->wr >= 0) closesocket(hu_sock(w->wr));
  free(w);
}

// The path in UTF-16 (a user's name in Chinese stays itself), its slashes Windows' own, one past MAX_PATH taken whole
// (`\\?\`). NULL when not UTF-8.
static wchar_t *hu_wide(const char *path) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *w = (wchar_t *)malloc(((size_t)n + 8) * sizeof(wchar_t));
  if (!w) return NULL;
  wchar_t *at = w;
  int drive = ((path[0] | 0x20) >= 'a' && (path[0] | 0x20) <= 'z' && path[1] == ':' && (path[2] == '/' || path[2] == '\\'));
  int unc = ((path[0] == '/' || path[0] == '\\') && (path[1] == '/' || path[1] == '\\') && path[2] != '?' && path[2] != '.');
  if (n >= MAX_PATH - 12 && (drive || unc)) {
    memcpy(at, unc ? L"\\\\?\\UNC" : L"\\\\?\\", (unc ? 7 : 4) * sizeof(wchar_t));
    at += unc ? 7 : 4;
  }
  wchar_t *from = at;
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, unc && at != w ? path + 1 : path, -1, at, n) <= 0) {
    free(w);
    return NULL;
  }
  for (wchar_t *p = from; *p; ++p) if (*p == L'/') *p = L'\\';
  return w;
}

int hu_memory_watch(const char *path) {
  wchar_t *wide = hu_wide(path);
  if (!wide) return -1;
  HANDLE dir = CreateFileW(wide, FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED, NULL);
  free(wide);
  if (dir == INVALID_HANDLE_VALUE) return -1;
  BY_HANDLE_FILE_INFORMATION info;
  hu_watch *w = NULL;
  if (!GetFileInformationByHandle(dir, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      !(w = (hu_watch *)calloc(1, sizeof *w))) {
    CloseHandle(dir);
    return -1;
  }
  w->dir = dir;
  w->rd = w->wr = -1;
  w->idle = CreateEventW(NULL, TRUE, FALSE, NULL);
  if (!w->idle || host_socketpair(&w->rd, &w->wr, 1) != 0) {
    hu_free(w);
    return -1;
  }
  int fd = -1;
  AcquireSRWLockExclusive(&hu_life);
  if (!hu_port) hu_port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1);
  if (hu_port && !hu_thread) hu_thread = CreateThread(NULL, 64 * 1024, hu_run, NULL, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
  if (hu_port && hu_thread && CreateIoCompletionPort(dir, hu_port, (ULONG_PTR)w, 0) == hu_port) {
    // The first read is made before the caller lists the directory, so nothing changed after the listing is missed.
    AcquireSRWLockExclusive(&hu_lock);
    if (hu_read(w)) {
      w->next = hu_watches;
      hu_watches = w;
      hu_count++;
      fd = w->rd;
    }
    ReleaseSRWLockExclusive(&hu_lock);
  }
  if (fd < 0) {
    hu_free(w);  // (no read outstanding on it)
    hu_stop_port();
  }
  ReleaseSRWLockExclusive(&hu_life);
  return fd;
}

// What was told since (bytes), or -1 once the watch ended (the directory gone: let it go and make it again).
int hu_memory_clear(int fd) {
  char b[256];
  int total = 0;
  for (;;) {
    int n = recv(hu_sock(fd), b, (int)sizeof b, 0);
    if (n > 0) { total += n; continue; }
    if (n == 0) return -1;
    return WSAGetLastError() == WSAEWOULDBLOCK ? total : -1;
  }
}

void hu_memory_unwatch(int fd) {
  AcquireSRWLockExclusive(&hu_life);
  AcquireSRWLockExclusive(&hu_lock);
  hu_watch **p = &hu_watches;
  while (*p && (*p)->rd != fd) p = &(*p)->next;
  hu_watch *w = *p;
  int reading = 0;
  if (w) {
    *p = w->next;
    w->closing = 1;
    reading = w->reading;
    if (reading) CancelIoEx(w->dir, &w->io);
  }
  ReleaseSRWLockExclusive(&hu_lock);
  if (w) {
    // The read's end comes through the port (cancelled or done), its OVERLAPPED in use until then.
    if (reading) WaitForSingleObject(w->idle, INFINITE);
    hu_free(w);
    hu_count--;
    hu_stop_port();
  }
  ReleaseSRWLockExclusive(&hu_life);
}
#else
int hu_memory_watch(const char *path) { (void)path; return -1; }
int hu_memory_clear(int fd) { (void)fd; return 0; }
void hu_memory_unwatch(int fd) { (void)fd; }
#endif
