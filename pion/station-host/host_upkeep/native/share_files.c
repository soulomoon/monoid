// What profile sharing and config.json writes need of the system (host_upkeep share*.pion, config.pion).
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../../host_native/native/net.h"

static wchar_t *sf_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n) <= 0) {
        free(w);
        return NULL;
    }
    return w;
}

int upkeep_write_private(const char *path, const char *bytes, int length) {
    if (!path || !bytes || length < 0) return 0;
    wchar_t *wpath = sf_to_wide(path);
    if (!wpath) return 0;
    size_t n = strlen(path);
    char *tmp = (char *)malloc(n + 48);
    if (!tmp) { free(wpath); return 0; }
    DWORD pid = GetCurrentProcessId();
    static volatile LONG64 sf_win_tmp_seq = 0;
    for (int tries = 0; tries < 16; ++tries) {
        unsigned long long seq = (unsigned long long)InterlockedIncrement64(&sf_win_tmp_seq);
        snprintf(tmp, n + 48, "%s.%lu.%llu.tmp", path, (unsigned long)pid, seq);
        wchar_t *wtmp = sf_to_wide(tmp);
        if (!wtmp) break;
        HANDLE h = CreateFileW(wtmp, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
        if (h == INVALID_HANDLE_VALUE) {
            DWORD err = GetLastError();
            free(wtmp);
            if (err == ERROR_FILE_EXISTS) continue;
            break;
        }
        int ok = 1;
        for (int off = 0; ok && off < length;) {
            DWORD chunk = (length - off > 65536) ? 65536U : (DWORD)(length - off);
            DWORD w = 0;
            if (!WriteFile(h, bytes + off, chunk, &w, NULL) || w == 0) ok = 0;
            else off += (int)w;
        }
        if (ok && !FlushFileBuffers(h)) ok = 0;
        if (!CloseHandle(h)) ok = 0;
        if (ok && MoveFileExW(wtmp, wpath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
            free(wtmp);
            free(tmp);
            free(wpath);
            return 1;
        }
        DeleteFileW(wtmp);
        free(wtmp);
        break;
    }
    free(tmp);
    free(wpath);
    return 0;
}

int upkeep_random_hex(int n, char *out) {
    unsigned char bytes[32];
    if (n < 1 || n > 32) return 0;
    if (!hn_random(bytes, (size_t)n)) return 0;
    for (int i = 0; i < n; ++i) snprintf(out + 2 * i, 3, "%02x", bytes[i]);
    return 1;
}

int upkeep_remove_file(const char *path) {
    if (!path) return 0;
    wchar_t *wpath = sf_to_wide(path);
    if (!wpath) return 0;
    BOOL ok = DeleteFileW(wpath);
    DWORD err = ok ? 0 : GetLastError();
    free(wpath);
    return (ok || err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? 1 : 0;
}

static SRWLOCK upkeep_config_mutex = SRWLOCK_INIT;
void upkeep_config_lock(void) { AcquireSRWLockExclusive(&upkeep_config_mutex); }
void upkeep_config_unlock(void) { ReleaseSRWLockExclusive(&upkeep_config_mutex); }

// Writes bytes to stderr: returns 0 on success, 1 on closed-stream error, 2 on transient error.
int upkeep_write_stderr(const char *bytes, int length) {
    if (!bytes || length <= 0) return 0;
    HANDLE h = GetStdHandle(STD_ERROR_HANDLE);
    if (h == NULL || h == INVALID_HANDLE_VALUE) return 1;
    int off = 0;
    while (off < length) {
        DWORD wrote = 0;
        if (!WriteFile(h, bytes + off, (DWORD)(length - off), &wrote, NULL)) {
            DWORD err = GetLastError();
            if (err == ERROR_BROKEN_PIPE || err == ERROR_NO_DATA || err == ERROR_INVALID_HANDLE || err == ERROR_BAD_PIPE) {
                return 1;
            }
            return 2;
        }
        if (wrote == 0) return 1;
        off += (int)wrote;
    }
    return 0;
}
#else
#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#elif defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#elif !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "../../host_native/native/net.h"

// A credential or config written whole for this user alone: a fresh 0600 file beside it, synced, then renamed over.
int upkeep_write_private(const char *path, const char *bytes, int length) {
    if (!path || !bytes || length < 0) return 0;
    size_t n = strlen(path);
    char *tmp = malloc(n + 48);
    if (!tmp) return 0;
    static unsigned long long sf_posix_tmp_seq = 0;
    for (int tries = 0; tries < 16; ++tries) {
        unsigned long long seq = __atomic_add_fetch(&sf_posix_tmp_seq, 1ULL, __ATOMIC_RELAXED);
        snprintf(tmp, n + 48, "%s.%d.%llu.tmp", path, (int)getpid(), seq);
        int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
        if (fd < 0) { if (errno == EEXIST) continue; break; }
        int ok = 1;
        for (int off = 0; ok && off < length;) {
            ssize_t w = write(fd, bytes + off, (size_t)(length - off));
            if (w < 0 && errno == EINTR) continue;
            if (w <= 0) ok = 0; else off += (int)w;
        }
        if (ok && fsync(fd) != 0) ok = 0;
        if (close(fd) != 0) ok = 0;
        if (ok && rename(tmp, path) == 0) { free(tmp); return 1; }
        unlink(tmp);
        break;
    }
    free(tmp);
    return 0;
}

// `n` random bytes (at most 32) as lowercase hex into `out` (2n+1 bytes); 1 when done.
int upkeep_random_hex(int n, char *out) {
    unsigned char bytes[32];
    if (n < 1 || n > 32) return 0;
    if (!hn_random(bytes, (size_t)n)) return 0;
    for (int i = 0; i < n; ++i) snprintf(out + 2 * i, 3, "%02x", bytes[i]);
    return 1;
}

// A file removed, or not there: 1; else 0.
int upkeep_remove_file(const char *path) {
    if (!path) return 0;
    return unlink(path) == 0 || errno == ENOENT ? 1 : 0;
}

// config.json's writers in this process take turns (read, change, write whole): two at once lost one's change.
static pthread_mutex_t upkeep_config_mutex = PTHREAD_MUTEX_INITIALIZER;
void upkeep_config_lock(void) { pthread_mutex_lock(&upkeep_config_mutex); }
void upkeep_config_unlock(void) { pthread_mutex_unlock(&upkeep_config_mutex); }

// Writes bytes to stderr (fd 2): returns 0 on success, 1 on closed-stream error (EIO/EPIPE/EBADF), 2 on transient error.
int upkeep_write_stderr(const char *bytes, int length) {
    if (!bytes || length <= 0) return 0;
    int off = 0;
    while (off < length) {
        ssize_t n = write(2, bytes + off, (size_t)(length - off));
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EIO || errno == EPIPE || errno == EBADF) return 1;
            return 2;
        }
        if (n == 0) return 1;
        off += (int)n;
    }
    return 0;
}
#endif
