// The same opened file supplies the sharing mode, size and Markdown bytes.
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static wchar_t *sf_utf8_to_wide(const char *s) {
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

static wchar_t *sf_final_path(HANDLE h) {
    DWORD need = GetFinalPathNameByHandleW(h, NULL, 0, FILE_NAME_NORMALIZED);
    if (need == 0) return NULL;
    wchar_t *buf = (wchar_t *)malloc(((size_t)need + 1) * sizeof(wchar_t));
    if (!buf) return NULL;
    DWORD got = GetFinalPathNameByHandleW(h, buf, need, FILE_NAME_NORMALIZED);
    if (got == 0 || got >= need) {
        free(buf);
        return NULL;
    }
    buf[got] = L'\0';
    return buf;
}

static int sf_is_name_surrogate_reparse(HANDLE h) {
    FILE_ATTRIBUTE_TAG_INFO info;
    if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &info, (DWORD)sizeof(info))) {
        return 1; /* fail closed */
    }
    if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        if ((info.ReparseTag & 0x20000000U) != 0) return 1;
    }
    return 0;
}

static int sf_validate_relative(const char *relative) {
    if (!relative || relative[0] == '\0' || relative[0] == '/' || relative[0] == '\\') return 0;
    const char *p = relative;
    while (*p != '\0') {
        const char *sep = p;
        while (*sep != '\0' && *sep != '/' && *sep != '\\') {
            if (*sep == ':') return 0;
            sep++;
        }
        size_t len = (size_t)(sep - p);
        if (len == 0 || len >= 256) return 0;
        if ((len == 1 && p[0] == '.') || (len == 2 && p[0] == '.' && p[1] == '.')) return 0;
        if (*sep == '\0') break;
        p = sep + 1;
        if (*p == '\0') return 0;
    }
    return 1;
}

void *host_skill_file(const char *root, const char *relative, int contents, int *length) {
    if (!root || !root[0] || !length || !sf_validate_relative(relative)) return NULL;
    *length = 0;

    wchar_t *wroot = sf_utf8_to_wide(root);
    if (!wroot) return NULL;
    HANDLE hroot = CreateFileW(
        wroot,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        NULL);
    if (hroot == INVALID_HANDLE_VALUE) {
        free(wroot);
        return NULL;
    }
    wchar_t *root_final = sf_final_path(hroot);
    CloseHandle(hroot);
    if (!root_final) {
        free(wroot);
        return NULL;
    }
    size_t rflen = wcslen(root_final);
    while (rflen > 1 && root_final[rflen - 1] == L'\\') rflen--;

    size_t rlen = strlen(root);
    while (rlen > 0 && (root[rlen - 1] == '/' || root[rlen - 1] == '\\')) rlen--;
    size_t rellen = strlen(relative);
    char *cur = (char *)malloc(rlen + 1 + rellen + 1);
    if (!cur) {
        free(root_final);
        free(wroot);
        return NULL;
    }
    memcpy(cur, root, rlen);
    size_t cpos = rlen;

    HANDLE hfile = INVALID_HANDLE_VALUE;
    const char *p = relative;
    while (*p != '\0') {
        const char *sep = p;
        while (*sep != '\0' && *sep != '/' && *sep != '\\') sep++;
        size_t clen = (size_t)(sep - p);
        int is_leaf = (*sep == '\0');
        cur[cpos++] = '\\';
        memcpy(cur + cpos, p, clen);
        cpos += clen;
        cur[cpos] = '\0';

        wchar_t *wcur = sf_utf8_to_wide(cur);
        if (!wcur) break;
        if (!is_leaf) {
            HANDLE hdir = CreateFileW(
                wcur,
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                NULL,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                NULL);
            free(wcur);
            if (hdir == INVALID_HANDLE_VALUE) break;
            FILE_ATTRIBUTE_TAG_INFO info;
            BOOL ok = GetFileInformationByHandleEx(hdir, FileAttributeTagInfo, &info, (DWORD)sizeof(info));
            CloseHandle(hdir);
            if (!ok || (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
                (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
                break;
            }
            p = sep + 1;
        } else {
            hfile = CreateFileW(
                wcur,
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                NULL,
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                NULL);
            free(wcur);
            break;
        }
    }
    free(cur);
    free(wroot);

    if (hfile == INVALID_HANDLE_VALUE) {
        free(root_final);
        return NULL;
    }

    char *data = NULL;
    do {
        if (GetFileType(hfile) != FILE_TYPE_DISK) break;
        BY_HANDLE_FILE_INFORMATION bhfi;
        if (!GetFileInformationByHandle(hfile, &bhfi)) break;
        if ((bhfi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) break;
        if (sf_is_name_surrogate_reparse(hfile)) break;

        wchar_t *file_final = sf_final_path(hfile);
        if (!file_final) break;
        size_t fflen = wcslen(file_final);
        int beneath = (fflen > rflen + 1) &&
            (_wcsnicmp(file_final, root_final, rflen) == 0) &&
            (file_final[rflen] == L'\\');
        free(file_final);
        if (!beneath) break;

        LARGE_INTEGER fsize;
        if (!GetFileSizeEx(hfile, &fsize) || fsize.QuadPart < 0 || fsize.QuadPart > 512 * 1024) break;
        size_t size = contents ? (size_t)fsize.QuadPart : 0;
        data = (char *)malloc(size + 1);
        if (!data) break;
        size_t used = 0;
        while (used < size) {
            DWORD chunk = (size - used > 65536U) ? 65536U : (DWORD)(size - used);
            DWORD got = 0;
            if (!ReadFile(hfile, data + used, chunk, &got, NULL) || got == 0) {
                free(data);
                data = NULL;
                break;
            }
            used += (size_t)got;
        }
        if (data) {
            data[used] = '\0';
            *length = (int)used;
        }
    } while (0);

    CloseHandle(hfile);
    free(root_final);
    return data;
}

int host_disk_space(const char *path, int64_t *out_free, int64_t *out_total) {
    if (out_free) *out_free = 0;
    if (out_total) *out_total = 0;
    if (!path || !path[0]) return -1;
    wchar_t *wpath = sf_utf8_to_wide(path);
    if (!wpath) return -1;
    ULARGE_INTEGER avail, total;
    BOOL ok = GetDiskFreeSpaceExW(wpath, &avail, &total, NULL);
    free(wpath);
    if (!ok) return -1;
    if (out_free) *out_free = (int64_t)avail.QuadPart;
    if (out_total) *out_total = (int64_t)total.QuadPart;
    return 0;
}
#else
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>
#ifndef __APPLE__
#include <linux/openat2.h>
#include <sys/syscall.h>
#endif

#ifdef __APPLE__
// Single-syscall lookup from the pinned root dirfd using Darwin's O_NOFOLLOW_ANY and
// O_RESOLVE_BENEATH, plus F_GETPATH verification against the canonical root path.
static int open_beneath_nofollow(int parent, const char *relative) {
    if (!relative || relative[0] == '\0' || relative[0] == '/') return -1;
    const char *p = relative;
    while (*p != '\0') {
        const char *slash = strchr(p, '/');
        size_t len = slash ? (size_t)(slash - p) : strlen(p);
        if (len == 0 || len >= NAME_MAX) return -1;
        if ((len == 1 && p[0] == '.') || (len == 2 && p[0] == '.' && p[1] == '.')) return -1;
        if (!slash) break;
        p = slash + 1;
        if (*p == '\0') return -1;
    }
#if !defined(O_NOFOLLOW_ANY) || !defined(O_RESOLVE_BENEATH)
#error "macOS build requires O_NOFOLLOW_ANY and O_RESOLVE_BENEATH for fail-closed skill_file lookup"
#endif
    int fd = openat(parent, relative, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW_ANY | O_RESOLVE_BENEATH);
    if (fd < 0) return -1;
    char root_path[PATH_MAX];
    char file_path[PATH_MAX];
    if (fcntl(parent, F_GETPATH, root_path) != 0 || fcntl(fd, F_GETPATH, file_path) != 0) {
        close(fd);
        return -1;
    }
    size_t rlen = strlen(root_path);
    while (rlen > 1 && root_path[rlen - 1] == '/') rlen--;
    int beneath = (rlen == 1 && root_path[0] == '/')
        ? (file_path[0] == '/' && file_path[1] != '\0')
        : (strncmp(file_path, root_path, rlen) == 0 && file_path[rlen] == '/' && file_path[rlen + 1] != '\0');
    if (!beneath) {
        close(fd);
        return -1;
    }
    return fd;
}
#endif

void *host_skill_file(const char *root, const char *relative, int contents, int *length) {
    int parent = open(root, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
    if (parent < 0) return NULL;
#ifdef __APPLE__
    int fd = open_beneath_nofollow(parent, relative);
#else
    struct open_how how = {
        .flags = O_RDONLY | O_CLOEXEC | O_NONBLOCK,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS,
    };
    int fd = syscall(SYS_openat2, parent, relative, &how, sizeof(how));
#endif
    close(parent);
    if (fd < 0) return NULL;
    struct stat st;
    char *data = NULL;
    if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && (st.st_mode & 0077) &&
        st.st_size >= 0 && st.st_size <= 512 * 1024) {
        size_t size = contents ? (size_t)st.st_size : 0;
        data = malloc(size + 1);
        size_t used = 0;
        while (data && used < size) {
            ssize_t n = read(fd, data + used, size - used);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) {
                free(data);
                data = NULL;
                break;
            }
            used += (size_t)n;
        }
        *length = (int)used;
    }
    close(fd);
    return data;
}

int host_disk_space(const char *path, int64_t *out_free, int64_t *out_total) {
    if (out_free) *out_free = 0;
    if (out_total) *out_total = 0;
    if (!path || !path[0]) return -1;
    struct statvfs st;
    if (statvfs(path, &st) != 0) return -1;
    uint64_t frsize = st.f_frsize ? (uint64_t)st.f_frsize : (uint64_t)st.f_bsize;
    if (out_free) *out_free = (int64_t)((uint64_t)st.f_bavail * frsize);
    if (out_total) *out_total = (int64_t)((uint64_t)st.f_blocks * frsize);
    return 0;
}
#endif
