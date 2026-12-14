#if defined(_WIN32) && !defined(_WIN32_WINNT)
#define _WIN32_WINNT 0x0A00
#endif

// Sessions owns the asynchronous event queue. Search uses only synchronous
// builder calls and captures its two index notices on the calling thread.
#define STH_SHARED_QUEUE 1
#define sth_write_stdout host_reader_stdout
#include "../../../station/packages/host_shim/native/station_host.c"
#undef sth_write_stdout

// (station_host.c's lock: a pthread mutex, Windows' SRW lock)
static sth_lock_t owners_lock = STH_LOCK_INIT;
#ifdef _WIN32
#define strdup _strdup
#endif
static unsigned owners;
static char *shell_directory;
static _Thread_local int notices = -1;

int host_acquire_shell(const char *dir) {
    sth_lock(&owners_lock);
    int ok = 0;
    if (!owners) {
        shell_directory = strdup(dir);
        if (shell_directory && sth_start(dir, 0)) ok = 1;
        else { free(shell_directory); shell_directory = NULL; }
    } else {
        ok = shell_directory != NULL && strcmp(dir, shell_directory) == 0;
    }
    if (ok) ++owners;
    sth_unlock(&owners_lock);
    return ok;
}

void host_release_shell(void) {
    sth_lock(&owners_lock);
    if (owners > 0 && --owners == 0) {
        sth_stop();
        free(shell_directory);
        shell_directory = NULL;
    }
    sth_unlock(&owners_lock);
}

int32_t sth_write_stdout(const uint8_t *data, int64_t len) {
    if (notices < 0) return host_reader_stdout(data, len);
    const char scope[] = "{\"scopePending\":true}\n";
    const char sessions[] = "{\"sessionListPending\":true}\n";
    if (len == sizeof(scope)-1 && !memcmp(data, scope, len)) notices |= 1;
    else if (len == sizeof(sessions)-1 && !memcmp(data, sessions, len)) notices |= 2;
    else return 0;
    return 1;
}

int upkeep_search_open(const char *dir) {
    if (notices >= 0 || !host_acquire_shell(dir)) return 0;
    notices = 0;
    return 1;
}

int upkeep_search_signals(void) {
    int flags = notices;
    notices = 0;
    return flags;
}

void upkeep_search_close(void) {
    if (notices < 0) return;
    notices = -1;
    host_release_shell();
}

// station_cloud's files are read and removed strictly: only a file that is not there is none. Any other failure (no
// permission, a directory, a path through a file, I/O) is told, never taken for a file that is absent.

// The longest a Pion String (an Int) can hold: leave room for NUL / allocator alignment so whatever
// write_private_text wrote reads back whole without overflowing 32-bit length arithmetic.
#define HOST_READ_MOST ((size_t)INT32_MAX - 16)

#ifdef _WIN32
// `path` (UTF-8) as Windows names it (malloc'd; NULL when it is not UTF-8 or out of memory).
static wchar_t *host_wide_path(const char *path) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = malloc((size_t)n * sizeof(wchar_t));
    if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, w, n) != n) { free(w); w = NULL; }
    return w;
}

static int host_absent(DWORD e) { return e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND; }

// As below: only a disk file (FILE_TYPE_DISK, not a directory, pipe or device) is read; only a file that is not there
// is none.
char *host_read_regular(const char *path, int64_t *len) {
    *len = -1;
    wchar_t *w = host_wide_path(path);
    if (!w) return NULL;
    HANDLE h = CreateFileW(w, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                           FILE_ATTRIBUTE_NORMAL, NULL);
    DWORD opened = GetLastError();
    free(w);
    if (h == INVALID_HANDLE_VALUE) {
        if (host_absent(opened)) *len = 0;
        return NULL;
    }
    char *buf = NULL;
    BY_HANDLE_FILE_INFORMATION info;
    if (GetFileType(h) == FILE_TYPE_DISK && GetFileInformationByHandle(h, &info) &&
        !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
        uint64_t size = ((uint64_t)info.nFileSizeHigh << 32) | info.nFileSizeLow;
        if (size <= HOST_READ_MOST) {
            size_t cap = (size_t)size + 1, n = 0;
            buf = malloc(cap);
            while (buf) {
                if (n == cap) {
                    if (cap > HOST_READ_MOST) { free(buf); buf = NULL; break; }
                    size_t grown = cap > (HOST_READ_MOST + 1) / 2 ? HOST_READ_MOST + 1 : cap * 2;
                    char *more = realloc(buf, grown);
                    if (!more) { free(buf); buf = NULL; break; }
                    buf = more;
                    cap = grown;
                }
                size_t want = cap - n;
                DWORD got = 0;
                if (!ReadFile(h, buf + n, want > 0x40000000u ? 0x40000000u : (DWORD)want, &got, NULL)) {
                    free(buf);
                    buf = NULL;
                    break;
                }
                if (got == 0 && n > HOST_READ_MOST) { free(buf); buf = NULL; break; }
                if (got == 0) { *len = (int64_t)n; break; }
                n += got;
            }
        }
    }
    CloseHandle(h);
    return buf;
}

// 1 when `path` is gone (removed now or not there), 0 when it could not be removed.
int host_remove_file(const char *path) {
    wchar_t *w = host_wide_path(path);
    if (!w) return 0;
    int gone = DeleteFileW(w) || host_absent(GetLastError());
    free(w);
    return gone;
}
#else
// The whole of a regular file of at most HOST_READ_MOST bytes (malloc'd, its size in *len), or NULL with *len 0 when
// it is not there and -1 else. O_NONBLOCK keeps a FIFO from holding the open; fstat then refuses it.
char *host_read_regular(const char *path, int64_t *len) {
    *len = -1;
    int fd;
    do fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK); while (fd < 0 && errno == EINTR);
    if (fd < 0) {
        if (errno == ENOENT) *len = 0;
        return NULL;
    }
    struct stat st;
    size_t cap = 0, n = 0;
    char *buf = NULL;
    if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size >= 0 && (uint64_t)st.st_size <= HOST_READ_MOST) {
        cap = (size_t)st.st_size + 1;
        buf = malloc(cap);
        while (buf) {
            if (n == cap) {
                if (cap > HOST_READ_MOST) { free(buf); buf = NULL; break; }
                size_t grown = cap > (HOST_READ_MOST + 1) / 2 ? HOST_READ_MOST + 1 : cap * 2;
                char *more = realloc(buf, grown);
                if (!more) { free(buf); buf = NULL; break; }
                buf = more;
                cap = grown;
            }
            ssize_t got = read(fd, buf + n, cap - n);
            if (got < 0 && errno == EINTR) continue;
            if (got < 0) { free(buf); buf = NULL; break; }
            if (got == 0 && n > HOST_READ_MOST) { free(buf); buf = NULL; break; }
            if (got == 0) { *len = (int64_t)n; break; }
            n += (size_t)got;
        }
    }
    close(fd);
    return buf;
}

// 1 when `path` is gone (removed now or not there), 0 when it could not be removed.
int host_remove_file(const char *path) {
    return unlink(path) == 0 || errno == ENOENT;
}
#endif

// Only snapshot reads request the stability check. On -3 the caller
// reads the file strictly without using or populating the cache.
#include "snapshot_time.h"
#ifdef _WIN32

// Nanosecond-resolution regular-file fingerprint (dev:ino:size:mtimeNs:ctimeNs).
// Returns: >0 (written length) for a regular file, 0 ONLY for ENOENT/ERROR_FILE_NOT_FOUND, -2 for non-regular file, -1 on other errors.
int host_file_fingerprint(const char *path, char *buf, int cap, int stable_only) {
    if (!path || !buf || cap < 64) return -1;
    FILETIME sampled;
    if (stable_only) GetSystemTimeAsFileTime(&sampled);
    wchar_t *wp = host_wide_path(path);
    if (!wp) return -1;
    DWORD attrs = GetFileAttributesW(wp);
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        DWORD err = GetLastError();
        free(wp);
        return (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? 0 : -1;
    }
    if ((attrs & FILE_ATTRIBUTE_DIRECTORY) || (attrs & FILE_ATTRIBUTE_REPARSE_POINT)) {
        free(wp);
        return -2;
    }
    HANDLE h = CreateFileW(wp, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    free(wp);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD err = GetLastError();
        return (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? 0 : -1;
    }
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(h, &info)) {
        CloseHandle(h);
        return -1;
    }
    FILE_BASIC_INFO basic;
    if (!GetFileInformationByHandleEx(h, FileBasicInfo, &basic, (DWORD)sizeof(basic))) {
        CloseHandle(h);
        return -1;
    }
    CloseHandle(h);
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) return -2;
    uint64_t ino = ((uint64_t)info.nFileIndexHigh << 32) | (uint64_t)info.nFileIndexLow;
    uint64_t sz = ((uint64_t)info.nFileSizeHigh << 32) | (uint64_t)info.nFileSizeLow;
    uint64_t mtime = ((uint64_t)info.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)info.ftLastWriteTime.dwLowDateTime;
    uint64_t ctime = (uint64_t)basic.ChangeTime.QuadPart;
    if (stable_only) {
        uint64_t now = ((uint64_t)sampled.dwHighDateTime << 32) | sampled.dwLowDateTime;
        if (!host_snapshot_filetime_stable(now, mtime, ctime)) return -3;
    }
    int n = snprintf(buf, (size_t)cap, "%lu:%llu:%llu:%llu:%llu",
        (unsigned long)info.dwVolumeSerialNumber, (unsigned long long)ino,
        (unsigned long long)sz, (unsigned long long)mtime, (unsigned long long)ctime);
    return (n > 0 && n < cap) ? n : -1;
}
#else
#include <sys/stat.h>
#include <time.h>

// Nanosecond-resolution regular-file fingerprint (dev:ino:size:mtimeSec.mtimeNsec:ctimeSec.ctimeNsec).
// Returns: >0 (written length) for a regular file, 0 ONLY for ENOENT, -2 for non-regular file (e.g. symlink/dir), -1 on other errors.
int host_file_fingerprint(const char *path, char *buf, int cap, int stable_only) {
    if (!path || !buf || cap < 64) return -1;
    struct timespec sampled;
    if (stable_only) {
#ifdef CLOCK_REALTIME_COARSE
        if (clock_gettime(CLOCK_REALTIME_COARSE, &sampled) != 0) return -1;
#else
        if (clock_gettime(CLOCK_REALTIME, &sampled) != 0) return -1;
#endif
    }
    struct stat st;
    if (lstat(path, &st) != 0) return errno == ENOENT ? 0 : -1;
    if (!S_ISREG(st.st_mode)) return -2;
#ifdef __APPLE__
    long long m_sec = (long long)st.st_mtimespec.tv_sec, m_ns = (long long)st.st_mtimespec.tv_nsec;
    long long c_sec = (long long)st.st_ctimespec.tv_sec, c_ns = (long long)st.st_ctimespec.tv_nsec;
#else
    long long m_sec = (long long)st.st_mtim.tv_sec, m_ns = (long long)st.st_mtim.tv_nsec;
    long long c_sec = (long long)st.st_ctim.tv_sec, c_ns = (long long)st.st_ctim.tv_nsec;
#endif
    if (stable_only && !host_snapshot_stable(sampled.tv_sec, sampled.tv_nsec,
                                             m_sec, m_ns, c_sec, c_ns)) return -3;
    int n = snprintf(buf, (size_t)cap, "%llu:%llu:%lld:%lld.%09lld:%lld.%09lld",
        (unsigned long long)st.st_dev, (unsigned long long)st.st_ino, (long long)st.st_size,
        m_sec, m_ns, c_sec, c_ns);
    return (n > 0 && n < cap) ? n : -1;
}
#endif
