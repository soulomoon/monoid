// Sessions owns the asynchronous event queue. Search uses only synchronous
// builder calls and captures its two index notices on the calling thread.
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
        ok = strcmp(dir, shell_directory) == 0;
    }
    if (ok) ++owners;
    sth_unlock(&owners_lock);
    return ok;
}

void host_release_shell(void) {
    sth_lock(&owners_lock);
    if (--owners == 0) {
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
