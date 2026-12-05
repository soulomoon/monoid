// Publish only a complete, private seed. Concurrent first starts use the
// winner's inode. Never replace a damaged or unreadable existing identity.
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <bcrypt.h>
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
#else
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef __APPLE__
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
#endif
