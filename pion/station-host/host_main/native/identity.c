// Publish only a complete, private seed. Concurrent first starts use the
// winner's inode. Never replace a damaged or unreadable existing identity.
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <windows.h>
#include <bcrypt.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern void *host_owner_only_security(void);

static wchar_t *identity_wide(const char *utf8) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *w = malloc((size_t)n * sizeof(wchar_t));
  if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, w, n) != n) { free(w); w = NULL; }
  return w;
}

// `<dir>\<name>` as Windows names it (malloc'd).
static wchar_t *identity_path(const char *dir, const char *name) {
  size_t n = strlen(dir), m = strlen(name);
  char *p = malloc(n + m + 2);
  if (!p) return NULL;
  memcpy(p, dir, n);
  p[n] = '\\';
  memcpy(p + n + 1, name, m + 1);
  wchar_t *w = identity_wide(p);
  free(p);
  return w;
}

static int fill_seed_random(unsigned char *out, size_t len) {
  return BCRYPT_SUCCESS(BCryptGenRandom(NULL, out, (ULONG)len, BCRYPT_USE_SYSTEM_PREFERRED_RNG));
}

// secret.key itself, never through a link (a reparse point is refused, as O_NOFOLLOW refuses a symlink), sharing all
// (so it never keeps another first start from linking it or deleting its own temporary name), opened again for a
// while when one is in the middle of that (ERROR_SHARING_VIOLATION: 32 of 512 four-way first starts under Wine).
static HANDLE open_seed(const wchar_t *path) {
  for (int tries = 0;; ++tries) {
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                           OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (h != INVALID_HANDLE_VALUE || GetLastError() != ERROR_SHARING_VIOLATION || tries == 100) return h;
    Sleep(tries < 10 ? 1 : 10);
  }
}

// The complete seed `temp` published as secret.key, never over one there: a hard link (linkat's), else, on a file
// system with none (FAT), a rename without replacing. Whether secret.key is there now, this start's or another's.
static int publish_seed(const wchar_t *temp, const wchar_t *key) {
  if (CreateHardLinkW(key, temp, NULL)) return 1;
  DWORD e = GetLastError();
  if (e == ERROR_INVALID_FUNCTION || e == ERROR_NOT_SUPPORTED) {
    if (MoveFileExW(temp, key, MOVEFILE_WRITE_THROUGH)) return 1;
    e = GetLastError();
  }
  // (another start's there, or one in the middle of linking it: opened as it is, never replaced)
  return e == ERROR_ALREADY_EXISTS || e == ERROR_FILE_EXISTS || e == ERROR_ACCESS_DENIED || e == ERROR_SHARING_VIOLATION;
}

int host_seed(const char *dir, unsigned char seed[32]) {
  wchar_t *wdir = identity_wide(dir);
  if (!wdir) return -1;
  DWORD attrs = GetFileAttributesW(wdir);
  free(wdir);
  if (attrs == INVALID_FILE_ATTRIBUTES || !(attrs & FILE_ATTRIBUTE_DIRECTORY) || (attrs & FILE_ATTRIBUTE_REPARSE_POINT))
    return -1;
  wchar_t *key = identity_path(dir, "secret.key");
  if (!key) return -1;
  HANDLE fd = open_seed(key);
  if (fd == INVALID_HANDLE_VALUE && GetLastError() == ERROR_FILE_NOT_FOUND) {
    unsigned char tag[8];
    char name[32];
    wchar_t *temp = NULL;
    if (fill_seed_random(tag, sizeof tag)) {
      snprintf(name, sizeof name, ".seed-%02x%02x%02x%02x%02x%02x", tag[0], tag[1], tag[2], tag[3], tag[4], tag[5]);
      temp = identity_path(dir, name);
    }
    void *sd = temp ? host_owner_only_security() : NULL;
    SECURITY_ATTRIBUTES sa = { sizeof sa, sd, FALSE };
    HANDLE t = sd ? CreateFileW(temp, GENERIC_WRITE, 0, &sa, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL)
                  : INVALID_HANDLE_VALUE;
    if (t != INVALID_HANDLE_VALUE) {
      DWORD wrote = 0;
      int whole = fill_seed_random(seed, 32) && WriteFile(t, seed, 32, &wrote, NULL) && wrote == 32 &&
                  FlushFileBuffers(t);
      CloseHandle(t);
      // (a first start that won keeps its seed, as linkat's EEXIST does)
      if (whole && publish_seed(temp, key)) fd = open_seed(key);
      DeleteFileW(temp);
    }
    if (sd) LocalFree(sd);
    free(temp);
  }
  free(key);
  if (fd == INVALID_HANDLE_VALUE) return -1;
  BY_HANDLE_FILE_INFORMATION info;
  DWORD got = 0;
  int ok = GetFileType(fd) == FILE_TYPE_DISK && GetFileInformationByHandle(fd, &info) &&
           !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) &&
           info.nFileSizeHigh == 0 && info.nFileSizeLow == 32 && ReadFile(fd, seed, 32, &got, NULL) && got == 32;
  CloseHandle(fd);
  return ok ? 0 : -1;
}

int host_hardlink(const char *src, const char *dst) {
  wchar_t *wsrc = identity_wide(src);
  wchar_t *wdst = identity_wide(dst);
  if (!wsrc || !wdst) { free(wsrc); free(wdst); return -1; }
  BOOL ok = CreateHardLinkW(wdst, wsrc, NULL);
  free(wsrc);
  free(wdst);
  return ok ? 0 : -1;
}

// Atomically publish a private file with owner-only DACL set BEFORE rename.
// Never unlinks or modifies `path` on write failure.
static volatile LONG g_priv_write_seq = 0;
int host_write_private_atomic(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -1;
  wchar_t *wdst = identity_wide(path);
  if (!wdst) return -1;
  LONG seq = InterlockedIncrement(&g_priv_write_seq);
  size_t plen = strlen(path);
  char *tmp = (char *)malloc(plen + 48);
  if (!tmp) { free(wdst); return -1; }
  snprintf(tmp, plen + 48, "%s.tmp.%lu.%ld", path, (unsigned long)GetCurrentProcessId(), (long)seq);
  wchar_t *wtmp = identity_wide(tmp);
  free(tmp);
  if (!wtmp) { free(wdst); return -1; }
  void *sd = host_owner_only_security();
  if (!sd) { free(wtmp); free(wdst); return -1; }
  SECURITY_ATTRIBUTES sa = { sizeof sa, sd, FALSE };
  HANDLE h = CreateFileW(wtmp, GENERIC_WRITE, 0, &sa, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
  LocalFree(sd);
  if (h == INVALID_HANDLE_VALUE) { free(wtmp); free(wdst); return -1; }
  int ok = 1;
  int32_t off = 0;
  while (off < len) {
    DWORD wrote = 0;
    if (!WriteFile(h, data + off, (DWORD)(len - off), &wrote, NULL) || wrote == 0) { ok = 0; break; }
    off += (int32_t)wrote;
  }
  if (ok && !FlushFileBuffers(h)) ok = 0;
  CloseHandle(h);
  if (ok) {
    if (!MoveFileExW(wtmp, wdst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) ok = 0;
  }
  if (!ok) DeleteFileW(wtmp);
  free(wtmp);
  free(wdst);
  return ok ? 0 : -1;
}

int host_clear_watch(int fd) {
  char events[4096];
  for (;;) {
    int n = recv((SOCKET)(uintptr_t)fd, events, (int)sizeof events, 0);
    if (n > 0) continue;
    if (n == 0) return -1;
    if (WSAGetLastError() == WSAEWOULDBLOCK) return 0;
    return -1;
  }
}
#else
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef __APPLE__
#include <sys/inotify.h>
#include <sys/random.h>
#endif
#include <sys/stat.h>
#include <unistd.h>

static int fill_seed_random(unsigned char *out, size_t len) {
#ifdef __APPLE__
  arc4random_buf(out, len);
  return 1;
#else
  return getrandom(out, len, 0) == (ssize_t)len;
#endif
}

int host_seed(const char *dir, unsigned char seed[32]) {
  int d = open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (d < 0) return -1;
  int fd = openat(d, "secret.key", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0 && errno == ENOENT) {
    char *temp;
    if (asprintf(&temp, "%s/.seed-XXXXXX", dir) < 0) { close(d); return -1; }
    int t = mkostemp(temp, O_CLOEXEC);
    if (t >= 0) {
      if (fill_seed_random(seed, 32) && write(t, seed, 32) == 32 && fsync(t) == 0) {
        if (linkat(AT_FDCWD, temp, d, "secret.key", 0) == 0 || errno == EEXIST)
          fd = openat(d, "secret.key", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
      }
      close(t);
      unlink(temp);
    }
    free(temp);
  }
  close(d);
  if (fd < 0) return -1;
  struct stat st;
  int ok = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size == 32 && read(fd, seed, 32) == 32;
  close(fd);
  return ok ? 0 : -1;
}

int host_hardlink(const char *src, const char *dst) {
  return link(src, dst) == 0 ? 0 : -1;
}

// Atomically publish a private file with 0600 mode enforced BEFORE rename.
// Never unlinks or modifies `path` on write failure.
static unsigned long g_priv_write_seq = 0;
int host_write_private_atomic(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -1;
  unsigned long seq = __atomic_add_fetch(&g_priv_write_seq, 1UL, __ATOMIC_RELAXED);
  char *tmp = NULL;
  if (asprintf(&tmp, "%s.tmp.%ld.%lu", path, (long)getpid(), seq) < 0 || !tmp) return -1;
  int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) { free(tmp); return -1; }
  int ok = (fchmod(fd, 0600) == 0);
  int32_t off = 0;
  while (ok && off < len) {
    ssize_t n = write(fd, data + off, (size_t)(len - off));
    if (n < 0) {
      if (errno == EINTR) continue;
      ok = 0;
      break;
    }
    if (n == 0) { ok = 0; break; }
    off += (int32_t)n;
  }
  if (close(fd) != 0) ok = 0;
  if (ok && rename(tmp, path) != 0) ok = 0;
  if (!ok) unlink(tmp);
  free(tmp);
  return ok ? 0 : -1;
}

int host_clear_watch(int fd) {
  char events[4096] __attribute__((aligned(8)));
  for (;;) {
    ssize_t n = read(fd, events, sizeof events);
    if (n > 0) {
#ifndef __APPLE__
      ssize_t off = 0;
      while (off + (ssize_t)sizeof(struct inotify_event) <= n) {
        struct inotify_event ev;
        memcpy(&ev, events + off, sizeof ev);
        if (ev.mask & (IN_IGNORED | IN_UNMOUNT | IN_DELETE_SELF)) return -1;
        off += (ssize_t)sizeof(struct inotify_event) + (ssize_t)ev.len;
      }
#endif
      continue;
    }
    if (n == 0) return -1;
    if (errno == EINTR) continue;
    if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
    return -1;
  }
}
#endif
