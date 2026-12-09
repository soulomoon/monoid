// What the drive keeps of its own and where it lets things go (host_connects `drive_grants.pion`,
// `drive_transfer_state.pion`, `drive_trash.pion`): owner-only files put in place whole, owner-only folders, and the
// machine's trash (station/src/drive/trash.ts). Apart from connects_drive_fs.c, whose files it uses as they are.
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <windows.h>

#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800
#endif

int hc_path_write_atomic(const char *path, const char *data, int32_t len);
int hc_mkdir_p(const char *path);

// What the drive keeps of its own (its grant key, its transfers): put in place whole (the directory's own DACL).
int hc_path_write_private(const char *path, const char *data, int32_t len) { return hc_path_write_atomic(path, data, len); }
// Folders, as many as the path lacks (the directory's own DACL: what its parent gives).
int hc_mkdir_private(const char *path) { return hc_mkdir_p(path); }

// The trash (drive/trash.ts) takes nothing on Windows: none of these is asked there.
long long hc_path_dev(const char *path) { (void)path; return -ENOSYS; }
int hc_path_create_excl(const char *path, const char *data, int32_t len) { (void)path; (void)data; (void)len; return -ENOSYS; }
long long hc_uid(void) { return -1; }
int hc_trash_kind(void) { return 0; }
char *hc_trash_date(long long ms) { (void)ms; return NULL; }

typedef int32_t (*fn_ucal_canon)(const uint16_t *, int32_t, uint16_t *, int32_t, int8_t *, int32_t *);
typedef void *(*fn_ucal_open)(const uint16_t *, int32_t, const char *, int32_t, int32_t *);
typedef void (*fn_ucal_setMillis)(void *, double, int32_t *);
typedef int32_t (*fn_ucal_get)(const void *, int32_t, int32_t *);
typedef void (*fn_ucal_close)(void *);

static INIT_ONCE hc_icu_once = INIT_ONCE_STATIC_INIT;
static fn_ucal_canon hc_p_canon = NULL;
static fn_ucal_open hc_p_open = NULL;
static fn_ucal_setMillis hc_p_set = NULL;
static fn_ucal_get hc_p_get = NULL;
static fn_ucal_close hc_p_close = NULL;

static BOOL CALLBACK hc_icu_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
  (void)once; (void)param; (void)ctx;
  HMODULE mod = LoadLibraryExW(L"icu.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (mod) {
    hc_p_canon = (fn_ucal_canon)(void *)GetProcAddress(mod, "ucal_getCanonicalTimeZoneID");
    hc_p_open = (fn_ucal_open)(void *)GetProcAddress(mod, "ucal_open");
    hc_p_set = (fn_ucal_setMillis)(void *)GetProcAddress(mod, "ucal_setMillis");
    hc_p_get = (fn_ucal_get)(void *)GetProcAddress(mod, "ucal_get");
    hc_p_close = (fn_ucal_close)(void *)GetProcAddress(mod, "ucal_close");
  }
  return TRUE;
}

static int hc_win_os_local(const SYSTEMTIME *utc_st, int *y, int *mo, int *d, int *h, int *mi, int *s) {
  SYSTEMTIME loc_st;
  DYNAMIC_TIME_ZONE_INFORMATION dtzi;
  TIME_ZONE_INFORMATION tzi;
  if (GetDynamicTimeZoneInformation(&dtzi) != TIME_ZONE_ID_INVALID &&
      GetTimeZoneInformationForYear(utc_st->wYear, &dtzi, &tzi) &&
      SystemTimeToTzSpecificLocalTime(&tzi, utc_st, &loc_st)) {
    *y = (int)loc_st.wYear; *mo = (int)loc_st.wMonth; *d = (int)loc_st.wDay;
    *h = (int)loc_st.wHour; *mi = (int)loc_st.wMinute; *s = (int)loc_st.wSecond;
    return 1;
  }
  if (SystemTimeToTzSpecificLocalTime(NULL, utc_st, &loc_st)) {
    *y = (int)loc_st.wYear; *mo = (int)loc_st.wMonth; *d = (int)loc_st.wDay;
    *h = (int)loc_st.wHour; *mi = (int)loc_st.wMinute; *s = (int)loc_st.wSecond;
    return 1;
  }
  return 0;
}

// Convert using Windows 10 1903+/11 System32 icu.dll; rejects unknown IDs via ucal_getCanonicalTimeZoneID.
static int hc_win_icu_local(const char *tz, int64_t ms, int *y, int *mo, int *d, int *h, int *mi, int *s) {
  InitOnceExecuteOnce(&hc_icu_once, hc_icu_init_cb, NULL, NULL);
  if (!hc_p_canon || !hc_p_open || !hc_p_set || !hc_p_get || !hc_p_close) return 0;
  uint16_t wtz[128], canon[128];
  int wlen = MultiByteToWideChar(CP_UTF8, 0, tz, -1, (wchar_t *)wtz, 128);
  if (wlen <= 1) return 0;
  int8_t is_sys = 0;
  int32_t status = 0;
  int32_t clen = hc_p_canon(wtz, wlen - 1, canon, 128, &is_sys, &status);
  if (status > 0 || clen <= 0 || clen >= 128 || !is_sys) return 0;
  if (clen == 11 && memcmp(canon, L"Etc/Unknown", 11 * sizeof(uint16_t)) == 0) return 0;
  void *cal = hc_p_open(canon, clen, NULL, 1 /* UCAL_GREGORIAN */, &status);
  if (!cal || status > 0) { if (cal) hc_p_close(cal); return 0; }
  hc_p_set(cal, (double)ms, &status);
  if (status > 0) { hc_p_close(cal); return 0; }
  *y = (int)hc_p_get(cal, 1 /* UCAL_YEAR */, &status);
  *mo = (int)hc_p_get(cal, 2 /* UCAL_MONTH */, &status) + 1;
  *d = (int)hc_p_get(cal, 5 /* UCAL_DATE */, &status);
  *h = (int)hc_p_get(cal, 11 /* UCAL_HOUR_OF_DAY */, &status);
  *mi = (int)hc_p_get(cal, 12 /* UCAL_MINUTE */, &status);
  *s = (int)hc_p_get(cal, 13 /* UCAL_SECOND */, &status);
  hc_p_close(cal);
  return status <= 0;
}

static int hc_is_ascii_alpha(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

static int hc_is_ascii_digit(char c) {
  return c >= '0' && c <= '9';
}

// Strict Microsoft CRT _tzset syntax: tzn[+|-]hh[:mm[:ss]][dzn]\0
static int hc_win_is_crt_posix_tz(const char *tz) {
  if (!hc_is_ascii_alpha(tz[0]) || !hc_is_ascii_alpha(tz[1]) || !hc_is_ascii_alpha(tz[2])) return 0;
  const char *p = tz + 3;
  if (*p == '+' || *p == '-') p++;
  if (!hc_is_ascii_digit(*p)) return 0;
  p++;
  if (hc_is_ascii_digit(*p)) p++;
  if (*p == ':') {
    p++;
    if (!hc_is_ascii_digit(*p)) return 0;
    p++;
    if (hc_is_ascii_digit(*p)) p++;
    if (*p == ':') {
      p++;
      if (!hc_is_ascii_digit(*p)) return 0;
      p++;
      if (hc_is_ascii_digit(*p)) p++;
    }
  }
  if (*p == '\0') return 1;
  if (!hc_is_ascii_alpha(p[0]) || !hc_is_ascii_alpha(p[1]) || !hc_is_ascii_alpha(p[2])) return 0;
  return p[3] == '\0';
}

int hc_zip_has_iana_tz(void) {
  InitOnceExecuteOnce(&hc_icu_once, hc_icu_init_cb, NULL, NULL);
  return (hc_p_canon && hc_p_open && hc_p_set && hc_p_get && hc_p_close) ? 1 : 0;
}

// Local DOS date/time honoring OS dynamic timezone when TZ is unset, or System32 icu.dll -> CRT POSIX TZ ->
// OS dynamic timezone fallback when TZ is set, clamped to 1980-01-01 00:00:00 .. 2107-12-31 23:59:58 (zip.ts `dos`).
int64_t hc_zip_dos_time(int64_t ms) {
  const int64_t MIN_DOS = ((int64_t)0x0021 << 16) | 0x0000;
  const int64_t MAX_DOS = ((int64_t)0xFF9F << 16) | 0xBF7D;
  if (ms < 315360000000LL) return MIN_DOS;
  if (ms >= 4355078400000LL) return MAX_DOS;
  int64_t sec_utc = ms / 1000LL;
  uint64_t ticks = 116444736000000000ULL + (uint64_t)sec_utc * 10000000ULL;
  FILETIME ft;
  ft.dwLowDateTime = (DWORD)(ticks & 0xFFFFFFFFULL);
  ft.dwHighDateTime = (DWORD)(ticks >> 32);
  SYSTEMTIME utc_st;
  if (!FileTimeToSystemTime(&ft, &utc_st)) return MIN_DOS;

  const char *tz = getenv("TZ");
  if (tz && tz[0] == ':') tz++;
  int year = 0, mon = 0, day = 0, hour = 0, min = 0, sec = 0;
  int resolved = 0;
  if (!tz || tz[0] == '\0') {
    resolved = hc_win_os_local(&utc_st, &year, &mon, &day, &hour, &min, &sec);
  } else if (strcmp(tz, "UTC") == 0 || strcmp(tz, "GMT") == 0 || strcmp(tz, "Etc/UTC") == 0 ||
             strcmp(tz, "Etc/GMT") == 0 || strcmp(tz, "Z") == 0) {
    year = (int)utc_st.wYear; mon = (int)utc_st.wMonth; day = (int)utc_st.wDay;
    hour = (int)utc_st.wHour; min = (int)utc_st.wMinute; sec = (int)utc_st.wSecond;
    resolved = 1;
  } else {
    resolved = hc_win_icu_local(tz, ms, &year, &mon, &day, &hour, &min, &sec);
    if (!resolved && hc_win_is_crt_posix_tz(tz)) {
      _tzset();
      __time64_t t = (__time64_t)sec_utc;
      struct tm tm;
      if (_localtime64_s(&tm, &t) == 0) {
        year = tm.tm_year + 1900; mon = tm.tm_mon + 1; day = tm.tm_mday;
        hour = tm.tm_hour; min = tm.tm_min; sec = tm.tm_sec;
        resolved = 1;
      }
    }
    if (!resolved) resolved = hc_win_os_local(&utc_st, &year, &mon, &day, &hour, &min, &sec);
  }
  if (!resolved) return MIN_DOS;
  if (year < 1980) return MIN_DOS;
  if (year > 2107) return MAX_DOS;
  if (sec < 0) sec = 0;
  if (sec > 59) sec = 59;
  uint32_t dos_time = ((uint32_t)hour << 11) | ((uint32_t)min << 5) | (uint32_t)(sec / 2);
  uint32_t dos_date = ((uint32_t)(year - 1980) << 9) | ((uint32_t)mon << 5) | (uint32_t)day;
  return ((int64_t)dos_date << 16) | (int64_t)dos_time;
}

int hc_set_tz(const char *tz) {
  int rc = _putenv_s("TZ", (tz && tz[0] != '\0') ? tz : "");
  _tzset();
  return rc;
}

int hc_path_set_mtime_ms(const char *path, int64_t ms) {
  if (!path || ms < 0) return -EINVAL;
  int wlen = MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0);
  if (wlen <= 0) return -EINVAL;
  wchar_t *wpath = (wchar_t *)malloc((size_t)wlen * sizeof(wchar_t));
  if (!wpath) return -ENOMEM;
  MultiByteToWideChar(CP_UTF8, 0, path, -1, wpath, wlen);
  HANDLE h = CreateFileW(wpath, FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  free(wpath);
  if (h == INVALID_HANDLE_VALUE) return -EIO;
  uint64_t ticks = 116444736000000000ULL + (uint64_t)ms * 10000ULL;
  FILETIME ft;
  ft.dwLowDateTime = (DWORD)(ticks & 0xFFFFFFFFULL);
  ft.dwHighDateTime = (DWORD)(ticks >> 32);
  int rc = SetFileTime(h, NULL, &ft, &ft) ? 0 : -EIO;
  CloseHandle(h);
  return rc;
}

int hc_path_truncate(const char *path, int64_t size) {
  if (!path || size < 0) return -EINVAL;
  int wlen = MultiByteToWideChar(CP_UTF8, 0, path, -1, NULL, 0);
  if (wlen <= 0) return -EINVAL;
  wchar_t *wpath = (wchar_t *)malloc((size_t)wlen * sizeof(wchar_t));
  if (!wpath) return -ENOMEM;
  MultiByteToWideChar(CP_UTF8, 0, path, -1, wpath, wlen);
  HANDLE h = CreateFileW(wpath, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  free(wpath);
  if (h == INVALID_HANDLE_VALUE) return -EIO;
  LARGE_INTEGER li;
  li.QuadPart = (LONGLONG)size;
  int rc = (SetFilePointerEx(h, li, NULL, FILE_BEGIN) && SetEndOfFile(h)) ? 0 : -EIO;
  CloseHandle(h);
  return rc;
}
#else
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

char *hc_random_hex(int32_t nbytes, int32_t *out_len);

static int write_all(int fd, const char *data, int32_t len) {
  int32_t done = 0;
  while (done < len) {
    ssize_t w = write(fd, data + done, (size_t)(len - done));
    if (w < 0) {
      if (errno == EINTR) continue;
      return -errno;
    }
    done += (int32_t)w;
  }
  return 0;
}

// What the drive keeps of its own (its grant key, its transfers): owner-only (0600), put in place whole.
int hc_path_write_private(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -EINVAL;
  char *nonce = hc_random_hex(12, NULL);
  if (!nonce) return -EIO;
  char tmp[PATH_MAX];
  int n = snprintf(tmp, sizeof(tmp), "%s.tmp.%s", path, nonce);
  free(nonce);
  if (n <= 0 || (size_t)n >= sizeof(tmp)) return -ENAMETOOLONG;
  int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return -errno;
  int rc = write_all(fd, data, len);
  if (rc == 0) (void)fsync(fd);
  close(fd);
  if (rc == 0 && rename(tmp, path) < 0) rc = -errno;
  if (rc != 0) unlink(tmp);
  return rc;
}

// The device a path is on, or -errno.
long long hc_path_dev(const char *path) {
  struct stat st;
  if (!path) return -EINVAL;
  if (stat(path, &st) != 0) return -errno;
  return (long long)st.st_dev;
}

// A new file made only where none is (`O_EXCL`), owner-only, with `data` in it: 0, or -errno (-EEXIST: one is there).
int hc_path_create_excl(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -EINVAL;
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return -errno;
  int rc = write_all(fd, data, len);
  close(fd);
  return rc;
}

long long hc_uid(void) { return (long long)getuid(); }

// Owner-only (0700) folders, as many as the path lacks.
int hc_mkdir_private(const char *path) {
  if (!path || path[0] == '\0') return -EINVAL;
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len >= sizeof(buf)) return -ENAMETOOLONG;
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i < len; i++) {
    if (buf[i] != '/') continue;
    buf[i] = '\0';
    if (mkdir(buf, 0700) < 0 && errno != EEXIST) return -errno;
    buf[i] = '/';
  }
  if (mkdir(buf, 0700) < 0 && errno != EEXIST) return -errno;
  return 0;
}

// The trash the machine's file browser deletes to (platform `trash`): 1 Finder's, 2 the freedesktop one.
int hc_trash_kind(void) {
#ifdef __APPLE__
  return 1;
#else
  return 2;
#endif
}

// When, in local time, as a `.trashinfo` says it (`YYYY-MM-DDTHH:MM:SS`).
char *hc_trash_date(long long ms) {
  time_t t = (time_t)(ms / 1000);
  struct tm tm;
  if (!localtime_r(&t, &tm)) return NULL;
  char *out = malloc(32);
  if (!out) return NULL;
  snprintf(out, 32, "%04d-%02d-%02dT%02d:%02d:%02d", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
  return out;
}

int hc_zip_has_iana_tz(void) { return 1; }

// Local DOS date/time packed as (dos_date << 16) | dos_time, clamped to 1980-01-01..2107-12-31 23:59:58 (zip.ts `dos`).
int64_t hc_zip_dos_time(int64_t ms) {
  const int64_t MIN_DOS = ((int64_t)0x0021 << 16) | 0x0000;
  const int64_t MAX_DOS = ((int64_t)0xFF9F << 16) | 0xBF7D;
  if (ms < 315360000000LL) return MIN_DOS;
  if (ms >= 4355078400000LL) return MAX_DOS;
  time_t t = (time_t)(ms / 1000LL);
  struct tm tm;
  if (!localtime_r(&t, &tm)) return MIN_DOS;
  int year = tm.tm_year + 1900;
  if (year < 1980) return MIN_DOS;
  if (year > 2107) return MAX_DOS;
  int sec = tm.tm_sec;
  if (sec < 0) sec = 0;
  if (sec > 59) sec = 59;
  uint32_t dos_time = ((uint32_t)tm.tm_hour << 11) | ((uint32_t)tm.tm_min << 5) | (uint32_t)(sec / 2);
  uint32_t dos_date = ((uint32_t)(year - 1980) << 9) | ((uint32_t)(tm.tm_mon + 1) << 5) | (uint32_t)tm.tm_mday;
  return ((int64_t)dos_date << 16) | (int64_t)dos_time;
}

int hc_set_tz(const char *tz) {
  int rc = (tz && tz[0] != '\0') ? setenv("TZ", tz, 1) : unsetenv("TZ");
  tzset();
  return rc;
}

int hc_path_set_mtime_ms(const char *path, int64_t ms) {
  if (!path) return -EINVAL;
  int64_t sec = ms >= 0 ? ms / 1000LL : (ms - 999LL) / 1000LL;
  int64_t rem = ms - sec * 1000LL;
  struct timespec ts[2];
  ts[0].tv_sec = (time_t)sec;
  ts[0].tv_nsec = (long)(rem * 1000000LL);
  ts[1] = ts[0];
  return utimensat(AT_FDCWD, path, ts, AT_SYMLINK_NOFOLLOW) == 0 ? 0 : -errno;
}

int hc_path_truncate(const char *path, int64_t size) {
  if (!path || size < 0) return -EINVAL;
  return truncate(path, (off_t)size) == 0 ? 0 : -errno;
}
#endif
