// Socket, wake, and no-symlink streaming file helpers for host_mesh.
#ifndef _WIN32
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef __APPLE__
#include <libproc.h>
#include <sys/event.h>
#else
#include <sys/eventfd.h>
#endif
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

int mesh_write_fin(int fd) {
  return shutdown(fd, SHUT_WR);
}

int mesh_abort_rst(int fd) {
  struct linger lg;
  lg.l_onoff = 1;
  lg.l_linger = 0;
  (void)setsockopt(fd, SOL_SOCKET, SO_LINGER, &lg, sizeof(lg));
  return close(fd);
}

int mesh_set_small_buf(int fd, int bytes) {
  return setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &bytes, sizeof(bytes)) == 0 ? 0 : -1;
}

int mesh_wake_new(void) {
#ifdef __APPLE__
  int kq = kqueue();
  if (kq < 0) return -1;
  if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(kq); return -1; }
  struct kevent ev;
  EV_SET(&ev, 1, EVFILT_USER, EV_ADD | EV_CLEAR, 0, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) { close(kq); return -1; }
  return kq;
#else
  return eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
#endif
}

void mesh_wake_signal(int fd) {
#ifdef __APPLE__
  if (fd < 0) return;
  struct kevent ev;
  EV_SET(&ev, 1, EVFILT_USER, 0, NOTE_TRIGGER, 0, NULL);
  while (kevent(fd, &ev, 1, NULL, 0, NULL) < 0 && errno == EINTR) {}
#else
  uint64_t one = 1;
  while (write(fd, &one, sizeof(one)) < 0 && errno == EINTR) {}
#endif
}

// Walks every segment of `rel` starting from trusted `base_dir` using
// openat(..., O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC) so no intermediate
// workspace, session, or subdirectory can ever traverse a symlink.
static int open_parent_dir_nofollow(const char *base_dir, const char *rel, int create_dirs, char *leaf_out, size_t leaf_cap) {
  if (!base_dir || !rel || rel[0] == '\0' || rel[0] == '/') return -1;
  int dirfd = open(base_dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
  if (dirfd < 0) return -1;
  const char *p = rel;
  while (1) {
    const char *slash = strchr(p, '/');
    if (!slash) {
      size_t len = strlen(p);
      if (len == 0 || len >= leaf_cap || strcmp(p, ".") == 0 || strcmp(p, "..") == 0) {
        close(dirfd);
        return -1;
      }
      memcpy(leaf_out, p, len + 1);
      return dirfd;
    }
    size_t len = (size_t)(slash - p);
    if (len == 0 || len >= 256) {
      close(dirfd);
      return -1;
    }
    char seg[256];
    memcpy(seg, p, len);
    seg[len] = '\0';
    if (strcmp(seg, ".") == 0 || strcmp(seg, "..") == 0) {
      close(dirfd);
      return -1;
    }
    int next = openat(dirfd, seg, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (next < 0 && errno == ENOENT && create_dirs) {
      if (mkdirat(dirfd, seg, 0700) == 0 || errno == EEXIST) {
        next = openat(dirfd, seg, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
      }
    }
    close(dirfd);
    if (next < 0) return -1;
    dirfd = next;
    p = slash + 1;
  }
}

int mesh_open_rel_nofollow(const char *base_dir, const char *rel, int for_write, int create_dirs) {
  char leaf[256];
  int dirfd = open_parent_dir_nofollow(base_dir, rel, create_dirs, leaf, sizeof(leaf));
  if (dirfd < 0) return -1;
  int flags = (for_write ? (O_RDWR | O_CREAT) : O_RDONLY) | O_NOFOLLOW | O_CLOEXEC;
  int fd = openat(dirfd, leaf, flags, 0600);
  close(dirfd);
  if (fd < 0) return -1;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -1;
  }
  return fd;
}

int mesh_pwrite_fd(int fd, const char *buf, int len, int64_t offset) {
  if (len <= 0) return 0;
  int total = 0;
  while (total < len) {
    ssize_t n = pwrite(fd, buf + total, (size_t)(len - total), (off_t)(offset + total));
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    total += (int)n;
  }
  return total;
}

int mesh_pread_fd(int fd, char *buf, int len, int64_t offset) {
  if (len <= 0) return 0;
  ssize_t n;
  do {
    n = pread(fd, buf, (size_t)len, (off_t)offset);
  } while (n < 0 && errno == EINTR);
  return (int)n;
}

int64_t mesh_file_size_fd(int fd) {
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
  return (int64_t)st.st_size;
}

int mesh_ftruncate_fd(int fd, int64_t size) {
  return ftruncate(fd, (off_t)size) == 0 ? 0 : -1;
}

int mesh_close_fd(int fd) {
  return close(fd);
}

int mesh_rename_rel_nofollow(const char *base_dir, const char *src_rel, const char *dst_rel) {
  char src_leaf[256];
  char dst_leaf[256];
  int src_dir = open_parent_dir_nofollow(base_dir, src_rel, 0, src_leaf, sizeof(src_leaf));
  if (src_dir < 0) return -1;
  int dst_dir = open_parent_dir_nofollow(base_dir, dst_rel, 1, dst_leaf, sizeof(dst_leaf));
  if (dst_dir < 0) {
    close(src_dir);
    return -1;
  }
  int rc = renameat(src_dir, src_leaf, dst_dir, dst_leaf);
  close(src_dir);
  close(dst_dir);
  return rc == 0 ? 0 : -1;
}

int mesh_unlink_rel_nofollow(const char *base_dir, const char *rel) {
  char leaf[256];
  int dirfd = open_parent_dir_nofollow(base_dir, rel, 0, leaf, sizeof(leaf));
  if (dirfd < 0) return -1;
  int rc = unlinkat(dirfd, leaf, 0);
  close(dirfd);
  return rc == 0 ? 0 : -1;
}

int mesh_symlink_test(const char *target, const char *linkpath) {
  return symlink(target, linkpath) == 0 ? 0 : -1;
}

int mesh_open_fds(void) {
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
  DIR *d = opendir("/proc/self/fd");
  if (!d) return -1;
  int count = 0;
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (ent->d_name[0] != '.') count++;
  }
  closedir(d);
  // Subtract 1 for the DIR fd opened by opendir itself.
  return count > 0 ? count - 1 : 0;
#endif
}

// The write end of `pid`'s stdin pipe among this process' descriptors (presence_tools.pion), made non-blocking so a
// child that stops reading (or a grandchild of another session holding the pipe) never holds its writer: -1 when not
// found. Asked right after the spawn, while the child's fd 0 is still the pipe std/proc gave it.
int mesh_stdin_writer_of(int pid) {
  int found = -1;
#ifdef __APPLE__
  struct pipe_fdinfo theirs;
  if (proc_pidfdinfo(pid, 0, PROC_PIDFDPIPEINFO, &theirs, sizeof theirs) != (int)sizeof theirs) return -1;
  int alloc = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, NULL, 0);
  if (alloc <= 0 || alloc > 64 * 1024 * 1024) return -1;
  alloc += 16 * (int)sizeof(struct proc_fdinfo);
  struct proc_fdinfo *fds = malloc((size_t)alloc);
  if (!fds) return -1;
  int got = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, fds, alloc);
  for (int i = 0; got > 0 && i < got / (int)sizeof(struct proc_fdinfo); ++i) {
    struct pipe_fdinfo mine;
    if (fds[i].proc_fdtype != PROX_FDTYPE_PIPE || fds[i].proc_fd < 3) continue;
    if (proc_pidfdinfo(getpid(), fds[i].proc_fd, PROC_PIDFDPIPEINFO, &mine, sizeof mine) != (int)sizeof mine) continue;
    if (mine.pipeinfo.pipe_handle == theirs.pipeinfo.pipe_peerhandle && (fcntl(fds[i].proc_fd, F_GETFL) & O_ACCMODE) == O_WRONLY) { found = fds[i].proc_fd; break; }
  }
  free(fds);
#else
  char path[64];
  struct stat theirs;
  snprintf(path, sizeof path, "/proc/%d/fd/0", pid);
  if (stat(path, &theirs) != 0 || !S_ISFIFO(theirs.st_mode)) return -1;
  DIR *d = opendir("/proc/self/fd");
  if (!d) return -1;
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    int fd = atoi(ent->d_name);
    struct stat mine;
    if (fd < 3 || fd == dirfd(d) || fstat(fd, &mine) != 0) continue;
    if (mine.st_dev == theirs.st_dev && mine.st_ino == theirs.st_ino && (fcntl(fd, F_GETFL) & O_ACCMODE) == O_WRONLY) { found = fd; break; }
  }
  closedir(d);
#endif
  if (found < 0) return -1;
  int fl = fcntl(found, F_GETFL);
  if (fl < 0 || fcntl(found, F_SETFL, fl | O_NONBLOCK) != 0) return -1;
  return found;
}

// What of `len` bytes went into a non-blocking pipe: >0 written, 0 none for now (full), -1 broken.
int mesh_write_some(int fd, const char *buf, int len) {
  for (;;) {
    ssize_t n = write(fd, buf, (size_t)len);
    if (n >= 0) return (int)n;
    if (errno == EINTR) continue;
    return errno == EAGAIN || errno == EWOULDBLOCK ? 0 : -1;
  }
}

// Waits until `fd` takes more or `ms` passed.
void mesh_wait_writable(int fd, int ms) {
  struct pollfd p = { .fd = fd, .events = POLLOUT };
  (void)poll(&p, 1, ms);
}

// A writer's blocking write is Windows' alone (its pipe is std/proc's): nothing to call off here.
int mesh_io_thread_self(void) { return 0; }
void mesh_io_cancel(int thread) { (void)thread; }
void mesh_io_thread_close(int thread) { (void)thread; }

// Non-blocking fd-verified regular-file write (zero stat->open TOCTOU on FIFOs/special files).
// Returns 0 on success (*out_size set), -2 ENOENT, -3 EACCES/EPERM, -5 non-regular/FIFO, -1 other IO error.
int mesh_write_regular_file(
    const char *path,
    const char *data,
    int64_t len,
    int mode,
    int append,
    int64_t *out_size) {
  if (out_size) *out_size = 0;
  if (!path || len < 0) return -1;
  int flags = O_WRONLY | O_CREAT | O_NONBLOCK | (append ? O_APPEND : 0);
  int fd = open(path, flags, (mode_t)mode);
  if (fd < 0) {
    int e = errno;
    if (e == ENOENT) return -2;
    if (e == EACCES || e == EPERM) return -3;
    if (e == ENXIO || e == EISDIR) return -5;
    return -1;
  }
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -5;
  }
  if (!append) {
    if (ftruncate(fd, 0) != 0) {
      close(fd);
      return -1;
    }
  }
  int64_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, data + off, (size_t)(len - off));
    if (n < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return -1;
    }
    if (n == 0) {
      close(fd);
      return -1;
    }
    off += (int64_t)n;
  }
  if (fstat(fd, &st) != 0) {
    close(fd);
    return -1;
  }
  if (out_size) *out_size = (int64_t)st.st_size;
  close(fd);
  return 0;
}
#else
// Windows: sockets are Winsock's (pion_rt.c's descriptors are SOCKETs); files are CRT descriptors over handles opened
// here (_open_osfhandle), each step of a relative path walked from the trusted base with every directory on the way
// held open without FILE_SHARE_DELETE (so none is renamed or replaced under the walk) and none a reparse point (a
// symlink or junction is refused, as O_NOFOLLOW refuses a symlink).
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <windows.h>
#include <errno.h>
#include <io.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern int host_socketpair(int *out_a, int *out_b, int nonblock);
extern void *host_owner_only_security(void);

static SOCKET mesh_sock(int fd) { return (SOCKET)(uintptr_t)(unsigned)fd; }

int mesh_write_fin(int fd) {
  return shutdown(mesh_sock(fd), SD_SEND) == 0 ? 0 : -1;
}

int mesh_abort_rst(int fd) {
  struct linger lg;
  lg.l_onoff = 1;
  lg.l_linger = 0;
  (void)setsockopt(mesh_sock(fd), SOL_SOCKET, SO_LINGER, (const char *)&lg, (int)sizeof(lg));
  return closesocket(mesh_sock(fd)) == 0 ? 0 : -1;
}

int mesh_set_small_buf(int fd, int bytes) {
  return setsockopt(mesh_sock(fd), SOL_SOCKET, SO_SNDBUF, (const char *)&bytes, (int)sizeof(bytes)) == 0 ? 0 : -1;
}

// A wake: the reading end of a socket pair (readable once signalled, as an eventfd), its writing end kept here by the
// reading end's number.
#define MESH_WAKES 64
static SRWLOCK mesh_wakes_lock = SRWLOCK_INIT;
static int mesh_wakes[MESH_WAKES][2];
static int mesh_wakes_n;

int mesh_wake_new(void) {
  int r = -1, w = -1;
  if (host_socketpair(&r, &w, 1) != 0) return -1;
  AcquireSRWLockExclusive(&mesh_wakes_lock);
  int kept = 0;
  for (int i = 0; i < mesh_wakes_n && !kept; ++i) {
    if (mesh_wakes[i][0] == r) { closesocket(mesh_sock(mesh_wakes[i][1])); mesh_wakes[i][1] = w; kept = 1; }
  }
  if (!kept && mesh_wakes_n < MESH_WAKES) {
    mesh_wakes[mesh_wakes_n][0] = r;
    mesh_wakes[mesh_wakes_n][1] = w;
    ++mesh_wakes_n;
    kept = 1;
  }
  ReleaseSRWLockExclusive(&mesh_wakes_lock);
  if (!kept) { closesocket(mesh_sock(r)); closesocket(mesh_sock(w)); return -1; }
  return r;
}

void mesh_wake_signal(int fd) {
  if (fd < 0) return;
  int w = -1;
  AcquireSRWLockShared(&mesh_wakes_lock);
  for (int i = 0; i < mesh_wakes_n; ++i) if (mesh_wakes[i][0] == fd) w = mesh_wakes[i][1];
  ReleaseSRWLockShared(&mesh_wakes_lock);
  char one = 1;
  if (w >= 0) (void)send(mesh_sock(w), &one, 1, 0);  // (a full buffer already says it)
}

static wchar_t *mesh_wide(const char *utf8, size_t len) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, (int)len, NULL, 0);
  if (n <= 0 && len) return NULL;
  wchar_t *w = malloc(((size_t)n + 1) * sizeof(wchar_t));
  if (!w) return NULL;
  if (len && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, (int)len, w, n) != n) { free(w); return NULL; }
  w[n] = L'\0';
  return w;
}

// `a` + "\" + `b` (malloc'd).
static wchar_t *mesh_join(const wchar_t *a, const wchar_t *b) {
  size_t n = wcslen(a), m = wcslen(b);
  wchar_t *out = malloc((n + m + 2) * sizeof(wchar_t));
  if (!out) return NULL;
  memcpy(out, a, n * sizeof(wchar_t));
  out[n] = L'\\';
  memcpy(out + n + 1, b, (m + 1) * sizeof(wchar_t));
  return out;
}

// A directory held open, not through a reparse point: its handle, or INVALID_HANDLE_VALUE.
static HANDLE mesh_hold_dir(const wchar_t *path) {
  HANDLE h = CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING,
                         FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (h == INVALID_HANDLE_VALUE) return h;
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(h, &info) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
    CloseHandle(h);
    return INVALID_HANDLE_VALUE;
  }
  return h;
}

// A segment Windows would read as something else is refused: empty, `.`, `..`, a drive or stream (`:`), a separator,
// or one ending in a dot or a space (Windows drops those: `.staging.` and `.staging ` are `.staging`, `...` is `..`).
static int mesh_segment_ok(const char *p, size_t len) {
  if (len == 0 || len >= 256 || p[len - 1] == '.' || p[len - 1] == ' ') return 0;
  for (size_t i = 0; i < len; ++i) if (p[i] == '\\' || p[i] == ':' || p[i] == '\0') return 0;
  return 1;
}

typedef struct {
  HANDLE held[64];  // every directory from the base down to the leaf's parent, held for the walk
  int n;
} mesh_walk;

static void mesh_walk_end(mesh_walk *wk) {
  while (wk->n > 0) CloseHandle(wk->held[--wk->n]);
}

// Walks every segment of `rel` from trusted `base_dir`, each directory held and none a reparse point (made 0700 when
// missing and `create_dirs`): the leaf's full path (malloc'd), or NULL.
static wchar_t *mesh_walk_parent(const char *base_dir, const char *rel, int create_dirs, mesh_walk *wk) {
  wk->n = 0;
  if (!base_dir || !rel || rel[0] == '\0' || rel[0] == '/' || rel[0] == '\\') return NULL;
  wchar_t *dir = mesh_wide(base_dir, strlen(base_dir));
  if (!dir) return NULL;
  HANDLE h = mesh_hold_dir(dir);
  if (h == INVALID_HANDLE_VALUE) { free(dir); return NULL; }
  wk->held[wk->n++] = h;
  const char *p = rel;
  for (;;) {
    const char *slash = strchr(p, '/');
    size_t len = slash ? (size_t)(slash - p) : strlen(p);
    wchar_t *seg = mesh_segment_ok(p, len) ? mesh_wide(p, len) : NULL;
    wchar_t *next = seg ? mesh_join(dir, seg) : NULL;
    free(seg);
    free(dir);
    dir = next;
    if (!dir) break;
    if (!slash) return dir;
    if (wk->n == (int)(sizeof wk->held / sizeof wk->held[0])) break;
    h = mesh_hold_dir(dir);
    if (h == INVALID_HANDLE_VALUE && create_dirs && GetLastError() == ERROR_FILE_NOT_FOUND) {
      void *sd = host_owner_only_security();
      SECURITY_ATTRIBUTES sa = { sizeof sa, sd, FALSE };
      if (sd && (CreateDirectoryW(dir, &sa) || GetLastError() == ERROR_ALREADY_EXISTS)) h = mesh_hold_dir(dir);
      if (sd) LocalFree(sd);
    }
    if (h == INVALID_HANDLE_VALUE) break;
    wk->held[wk->n++] = h;
    p = slash + 1;
  }
  free(dir);
  mesh_walk_end(wk);
  return NULL;
}

int mesh_open_rel_nofollow(const char *base_dir, const char *rel, int for_write, int create_dirs) {
  mesh_walk wk;
  wchar_t *leaf = mesh_walk_parent(base_dir, rel, create_dirs, &wk);
  if (!leaf) return -1;
  void *sd = for_write ? host_owner_only_security() : NULL;
  SECURITY_ATTRIBUTES sa = { sizeof sa, sd, FALSE };
  HANDLE f = INVALID_HANDLE_VALUE;
  if (!for_write || sd)
    f = CreateFileW(leaf, for_write ? GENERIC_READ | GENERIC_WRITE : GENERIC_READ,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, for_write ? &sa : NULL,
                    for_write ? OPEN_ALWAYS : OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (sd) LocalFree(sd);
  mesh_walk_end(&wk);
  free(leaf);
  if (f == INVALID_HANDLE_VALUE) return -1;
  BY_HANDLE_FILE_INFORMATION info;
  if (GetFileType(f) != FILE_TYPE_DISK || !GetFileInformationByHandle(f, &info) ||
      (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) {
    CloseHandle(f);
    return -1;
  }
  int fd = _open_osfhandle((intptr_t)f, (for_write ? _O_RDWR : _O_RDONLY) | _O_BINARY | _O_NOINHERIT);
  if (fd < 0) CloseHandle(f);
  return fd;
}

static HANDLE mesh_handle(int fd) {
  intptr_t h = fd >= 0 ? _get_osfhandle(fd) : -1;
  return h == -1 || h == -2 ? INVALID_HANDLE_VALUE : (HANDLE)h;
}

static OVERLAPPED mesh_at(int64_t offset) {
  OVERLAPPED at;
  memset(&at, 0, sizeof at);
  at.Offset = (DWORD)(uint64_t)offset;
  at.OffsetHigh = (DWORD)((uint64_t)offset >> 32);
  return at;
}

int mesh_pwrite_fd(int fd, const char *buf, int len, int64_t offset) {
  if (len <= 0) return 0;
  HANDLE h = mesh_handle(fd);
  if (h == INVALID_HANDLE_VALUE || offset < 0) return -1;
  int total = 0;
  while (total < len) {
    OVERLAPPED at = mesh_at(offset + total);
    DWORD n = 0;
    if (!WriteFile(h, buf + total, (DWORD)(len - total), &n, &at) || n == 0) return -1;
    total += (int)n;
  }
  return total;
}

int mesh_pread_fd(int fd, char *buf, int len, int64_t offset) {
  if (len <= 0) return 0;
  HANDLE h = mesh_handle(fd);
  if (h == INVALID_HANDLE_VALUE || offset < 0) return -1;
  OVERLAPPED at = mesh_at(offset);
  DWORD n = 0;
  if (!ReadFile(h, buf, (DWORD)len, &n, &at)) return GetLastError() == ERROR_HANDLE_EOF ? 0 : -1;
  return (int)n;
}

int64_t mesh_file_size_fd(int fd) {
  HANDLE h = mesh_handle(fd);
  LARGE_INTEGER size;
  if (h == INVALID_HANDLE_VALUE || GetFileType(h) != FILE_TYPE_DISK || !GetFileSizeEx(h, &size)) return -1;
  return (int64_t)size.QuadPart;
}

int mesh_ftruncate_fd(int fd, int64_t size) {
  HANDLE h = mesh_handle(fd);
  if (h == INVALID_HANDLE_VALUE || size < 0) return -1;
  FILE_END_OF_FILE_INFO end;
  end.EndOfFile.QuadPart = size;
  return SetFileInformationByHandle(h, FileEndOfFileInfo, &end, sizeof end) ? 0 : -1;
}

int mesh_close_fd(int fd) {
  return _close(fd);
}

int mesh_rename_rel_nofollow(const char *base_dir, const char *src_rel, const char *dst_rel) {
  mesh_walk from, to;
  wchar_t *src = mesh_walk_parent(base_dir, src_rel, 0, &from);
  if (!src) return -1;
  wchar_t *dst = mesh_walk_parent(base_dir, dst_rel, 1, &to);
  if (!dst) {
    mesh_walk_end(&from);
    free(src);
    return -1;
  }
  // (the source itself is a file, never a link: renaming a reparse point would move the link)
  DWORD attrs = GetFileAttributesW(src);
  int rc = attrs != INVALID_FILE_ATTRIBUTES && !(attrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) &&
                   MoveFileExW(src, dst, MOVEFILE_REPLACE_EXISTING)
               ? 0
               : -1;
  mesh_walk_end(&to);
  mesh_walk_end(&from);
  free(src);
  free(dst);
  return rc;
}

int mesh_unlink_rel_nofollow(const char *base_dir, const char *rel) {
  mesh_walk wk;
  wchar_t *leaf = mesh_walk_parent(base_dir, rel, 0, &wk);
  if (!leaf) return -1;
  // (DeleteFileW removes a link itself, never what it names, as unlinkat does)
  int rc = DeleteFileW(leaf) ? 0 : -1;
  mesh_walk_end(&wk);
  free(leaf);
  return rc;
}

int mesh_symlink_test(const char *target, const char *linkpath) {
  wchar_t *t = mesh_wide(target, strlen(target)), *l = mesh_wide(linkpath, strlen(linkpath));
  int rc = -1;
  if (t && l) {
    DWORD attrs = GetFileAttributesW(t);
    DWORD flags = SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE;
    if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY)) flags |= SYMBOLIC_LINK_FLAG_DIRECTORY;
    rc = CreateSymbolicLinkW(l, t, flags) ? 0 : -1;
  }
  free(t);
  free(l);
  return rc;
}

int mesh_open_fds(void) {
  DWORD n = 0;
  return GetProcessHandleCount(GetCurrentProcess(), &n) ? (int)n : -1;
}

// A child's stdin pipe is std/proc's own handle on Windows (proc_win.c), never one of this process's descriptors to
// find by pid: none (presence_tools.pion writes through pion_proc_write there).
int mesh_stdin_writer_of(int pid) {
  (void)pid;
  return -1;
}

// What of `len` bytes went into a descriptor's pipe: >0 written, 0 none for now (full, PIPE_NOWAIT), -1 broken.
int mesh_write_some(int fd, const char *buf, int len) {
  HANDLE h = mesh_handle(fd);
  if (h == INVALID_HANDLE_VALUE || len < 0) return -1;
  DWORD n = 0;
  if (!WriteFile(h, buf, (DWORD)len, &n, NULL)) return -1;
  return (int)n;
}

// Windows tells no pipe's room to take more: `ms` waited (the caller's bound, a full pipe's).
void mesh_wait_writable(int fd, int ms) {
  (void)fd;
  if (ms > 0) Sleep((DWORD)ms);
}

// The calling thread, for another to call off its blocking write (pion_proc_write's WriteFile on std/proc's pipe,
// which a grandchild still holding the pipe's other end may never read): a handle of its own, 0 when none. (A
// handle's value fits in 32 bits, as Windows keeps it for 32-bit processes.)
int mesh_io_thread_self(void) {
  HANDLE t = NULL;
  if (!DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(), &t, THREAD_TERMINATE, FALSE, 0))
    return 0;
  return (int)(intptr_t)t;
}

// Calls off what `thread` waits on in a synchronous write or read (its WriteFile fails ERROR_OPERATION_ABORTED).
void mesh_io_cancel(int thread) {
  if (thread != 0) (void)CancelSynchronousIo((HANDLE)(intptr_t)thread);
}

void mesh_io_thread_close(int thread) {
  if (thread != 0) CloseHandle((HANDLE)(intptr_t)thread);
}

int mesh_write_regular_file(
    const char *path,
    const char *data,
    int64_t len,
    int mode,
    int append,
    int64_t *out_size) {
  (void)mode;
  if (out_size) *out_size = 0;
  if (!path || len < 0) return -1;
  wchar_t *w = mesh_wide(path, strlen(path));
  if (!w) return -1;
  DWORD access = append ? FILE_APPEND_DATA : GENERIC_WRITE;
  HANDLE h = CreateFileW(
      w,
      access,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      NULL,
      OPEN_ALWAYS,
      FILE_ATTRIBUTE_NORMAL,
      NULL);
  free(w);
  if (h == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return -2;
    if (e == ERROR_ACCESS_DENIED) return -3;
    return -1;
  }
  if (GetFileType(h) != FILE_TYPE_DISK) {
    CloseHandle(h);
    return -5;
  }
  if (!append) {
    if (!SetEndOfFile(h)) {
      CloseHandle(h);
      return -1;
    }
  }
  int64_t off = 0;
  while (off < len) {
    DWORD chunk = (len - off > 0x7fffffff) ? 0x7fffffff : (DWORD)(len - off);
    DWORD written = 0;
    if (!WriteFile(h, data + off, chunk, &written, NULL) || written == 0) {
      CloseHandle(h);
      return -1;
    }
    off += (int64_t)written;
  }
  LARGE_INTEGER sz;
  if (!GetFileSizeEx(h, &sz)) {
    CloseHandle(h);
    return -1;
  }
  if (out_size) *out_size = (int64_t)sz.QuadPart;
  CloseHandle(h);
  return 0;
}
#endif

// List active OS IPv4 interfaces (`<name>|<addr>|<netmask>|<internal>\n`) for LAN/tailnet discovery.
#ifndef _WIN32
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
int mesh_list_ipv4_interfaces(char *out, int out_cap) {
  if (!out || out_cap <= 0) return -1;
  out[0] = '\0';
  struct ifaddrs *first = NULL;
  if (getifaddrs(&first) != 0) return 0;
  int pos = 0;
  for (struct ifaddrs *it = first; it; it = it->ifa_next) {
    if (!it->ifa_name || !it->ifa_addr || it->ifa_addr->sa_family != AF_INET) continue;
    if ((it->ifa_flags & (IFF_UP | IFF_RUNNING)) != (IFF_UP | IFF_RUNNING)) continue;
    char ip[INET_ADDRSTRLEN], mask[INET_ADDRSTRLEN] = "";
    if (!inet_ntop(AF_INET, &((struct sockaddr_in *)it->ifa_addr)->sin_addr, ip, sizeof ip)) continue;
    if (it->ifa_netmask && it->ifa_netmask->sa_family == AF_INET && !inet_ntop(AF_INET, &((struct sockaddr_in *)it->ifa_netmask)->sin_addr, mask, sizeof mask)) mask[0] = '\0';
    int n = snprintf(out + pos, (size_t)(out_cap - pos), "%s|%s|%s|%d\n", it->ifa_name, ip, mask, (it->ifa_flags & IFF_LOOPBACK) ? 1 : 0);
    if (n < 0 || pos + n >= out_cap) break;
    pos += n;
  }
  freeifaddrs(first);
  return pos;
}
#else
#include <ws2tcpip.h>
#include <iphlpapi.h>
int mesh_list_ipv4_interfaces(char *out, int out_cap) {
  if (!out || out_cap <= 0) return -1;
  out[0] = '\0';
  ULONG sz = 16384;
  IP_ADAPTER_ADDRESSES *buf = (IP_ADAPTER_ADDRESSES *)malloc(sz);
  if (!buf) return 0;
  ULONG rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, buf, &sz);
  if (rc == ERROR_BUFFER_OVERFLOW) {
    free(buf);
    if (!(buf = (IP_ADAPTER_ADDRESSES *)malloc(sz))) return 0;
    rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, NULL, buf, &sz);
  }
  int pos = 0;
  for (IP_ADAPTER_ADDRESSES *ad = (rc == NO_ERROR ? buf : NULL); ad; ad = ad->Next) {
    if (ad->OperStatus != IfOperStatusUp || !ad->FriendlyName) continue;
    int need = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, ad->FriendlyName, -1, NULL, 0, NULL, NULL);
    if (need <= 1) continue;
    char *name = (char *)malloc((size_t)need);
    if (!name) continue;
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, ad->FriendlyName, -1, name, need, NULL, NULL) <= 0) { free(name); continue; }
    int internal = (ad->IfType == IF_TYPE_SOFTWARE_LOOPBACK) ? 1 : 0;
    for (IP_ADAPTER_UNICAST_ADDRESS *ua = ad->FirstUnicastAddress; ua; ua = ua->Next) {
      if (!ua->Address.lpSockaddr || ua->Address.lpSockaddr->sa_family != AF_INET) continue;
      char ip[INET_ADDRSTRLEN];
      if (!inet_ntop(AF_INET, &((struct sockaddr_in *)ua->Address.lpSockaddr)->sin_addr, ip, sizeof ip)) continue;
      int n = snprintf(out + pos, (size_t)(out_cap - pos), "%s|%s||%d\n", name, ip, internal);
      if (n < 0 || pos + n >= out_cap) break;
      pos += n;
    }
    free(name);
  }
  free(buf);
  return pos;
}
#endif
