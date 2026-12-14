// std/proc owns its pipes internally. Upkeep needs one OS wait on stdout,
// process exit, and CancelToken, including children that close stdout early.
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static int cmd_buf_append(char **buf, size_t *len, size_t *cap, const char *s, size_t n) {
    if (*len + n + 1 > *cap) {
        size_t next = *cap ? *cap * 2 : 256;
        while (next < *len + n + 1) next *= 2;
        char *grown = (char *)realloc(*buf, next);
        if (!grown) return 0;
        *buf = grown;
        *cap = next;
    }
    if (n > 0) memcpy(*buf + *len, s, n);
    *len += n;
    (*buf)[*len] = '\0';
    return 1;
}

/* Windows CommandLineToArgvW quoting for CreateProcessW. */
static int cmd_append_arg(char **buf, size_t *len, size_t *cap, const char *arg) {
    size_t alen = strlen(arg);
    int need_quote = (alen == 0);
    for (size_t i = 0; i < alen && !need_quote; ++i) {
        if (arg[i] == ' ' || arg[i] == '\t' || arg[i] == '\n' || arg[i] == '\v' || arg[i] == '"') {
            need_quote = 1;
        }
    }
    if (!need_quote) return cmd_buf_append(buf, len, cap, arg, alen);
    if (!cmd_buf_append(buf, len, cap, "\"", 1)) return 0;
    size_t backslashes = 0;
    for (size_t i = 0; i < alen; ++i) {
        if (arg[i] == '\\') {
            backslashes++;
        } else if (arg[i] == '"') {
            for (size_t b = 0; b < backslashes * 2 + 1; ++b) {
                if (!cmd_buf_append(buf, len, cap, "\\", 1)) return 0;
            }
            if (!cmd_buf_append(buf, len, cap, "\"", 1)) return 0;
            backslashes = 0;
        } else {
            for (size_t b = 0; b < backslashes; ++b) {
                if (!cmd_buf_append(buf, len, cap, "\\", 1)) return 0;
            }
            backslashes = 0;
            if (!cmd_buf_append(buf, len, cap, &arg[i], 1)) return 0;
        }
    }
    for (size_t b = 0; b < backslashes * 2; ++b) {
        if (!cmd_buf_append(buf, len, cap, "\\", 1)) return 0;
    }
    return cmd_buf_append(buf, len, cap, "\"", 1);
}

static wchar_t *cmd_build_wide_cmdline(char **argv, int argc) {
    char *line = NULL;
    size_t len = 0, cap = 0;
    for (int i = 0; i < argc; ++i) {
        if (i > 0 && !cmd_buf_append(&line, &len, &cap, " ", 1)) {
            free(line);
            return NULL;
        }
        if (!cmd_append_arg(&line, &len, &cap, argv[i])) {
            free(line);
            return NULL;
        }
    }
    if (!line) return NULL;
    int wn = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, line, -1, NULL, 0);
    if (wn <= 0) {
        free(line);
        return NULL;
    }
    wchar_t *wline = (wchar_t *)malloc((size_t)wn * sizeof(wchar_t));
    if (!wline) {
        free(line);
        return NULL;
    }
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, line, -1, wline, wn) <= 0) {
        free(wline);
        free(line);
        return NULL;
    }
    free(line);
    return wline;
}

static wchar_t *cmd_wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    wchar_t *w = n > 0 ? (wchar_t *)malloc((size_t)n * sizeof(wchar_t)) : NULL;
    if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n) <= 0) { free(w); w = NULL; }
    return w;
}

/* What CreateProcessW is given: the program (NULL: the command line's first word), the command line, the
   environment (NULL: this process's), and whether its errors go where its output goes. */
typedef struct {
    wchar_t *app;
    wchar_t *line;
    wchar_t *env;
    int merge_err;
} cmd_launch_t;

static void cmd_launch_free(cmd_launch_t *l) {
    free(l->app);
    free(l->line);
    free(l->env);
}

/* An environment entry's name is `name` (Windows' names: case aside). */
static int cmd_entry_named(const wchar_t *entry, const wchar_t *name) {
    size_t n = wcslen(name);
    return _wcsnicmp(entry, name, n) == 0 && entry[n] == L'=';
}

/* An environment variable as UTF-8, read through the wide API (NULL: not set): the C runtime's getenv answers in
   the system's code page, which has no letters for a directory named outside it (a Chinese user name under 1252). */
static char *cmd_env_utf8(const char *name) {
    wchar_t *wname = cmd_wide(name);
    if (!wname) return NULL;
    DWORD need = GetEnvironmentVariableW(wname, NULL, 0);
    wchar_t *wval = need > 0 ? (wchar_t *)malloc((size_t)need * sizeof(wchar_t)) : NULL;
    DWORD got = wval ? GetEnvironmentVariableW(wname, wval, need) : 0;
    free(wname);
    char *out = NULL;
    if (wval && got < need) {
        int n = WideCharToMultiByte(CP_UTF8, 0, wval, (int)got + 1, NULL, 0, NULL, NULL);
        out = n > 0 ? (char *)malloc((size_t)n) : NULL;
        if (out && WideCharToMultiByte(CP_UTF8, 0, wval, (int)got + 1, out, n, NULL, NULL) <= 0) { free(out); out = NULL; }
    }
    free(wval);
    return out;
}

/* Program `name` on `path` (`;` between its directories, UTF-8) as an .exe, else an npm shim (.cmd, .bat), each looked
   at through the wide API: its path in `found` (`cap` bytes), else 0. */
static int cmd_find_on(const char *path, const char *name, char *found, size_t cap) {
    static const char *const exts[] = { ".exe", ".cmd", ".bat" };
    found[0] = 0;
    for (const char *dir = path; *dir; ) {
        const char *end = strchr(dir, ';');
        size_t dn = end ? (size_t)(end - dir) : strlen(dir);
        for (int k = 0; k < 3 && dn > 0; ++k) {
            if (dn + 1 + strlen(name) + 4 >= cap) break;
            snprintf(found, cap, "%.*s\\%s%s", (int)dn, dir, name, exts[k]);
            wchar_t *wf = cmd_wide(found);
            DWORD at = wf ? GetFileAttributesW(wf) : INVALID_FILE_ATTRIBUTES;
            free(wf);
            if (at != INVALID_FILE_ATTRIBUTES && !(at & FILE_ATTRIBUTE_DIRECTORY)) return 1;
        }
        dir += dn + (end ? 1 : 0);
    }
    found[0] = 0;
    return 0;
}

/* What machine_logins.pion reads on Windows (as cmd_launch_env reads and looks): a variable of this process's
   environment, UTF-8 (NULL: not set), and whether program `name` is on `path`. */
char *upkeep_env(const char *name, int *length) {
    char *v = cmd_env_utf8(name);
    if (v && length) *length = (int)strlen(v);
    return v;
}

int upkeep_program_on(const char *path, const char *name) {
    char found[MAX_PATH * 3 + 1];
    return path && name && cmd_find_on(path, name, found, sizeof found);
}

/* The directory this program's executable is in, UTF-8, through the wide API (NULL: not told): where a release keeps
   stillfail-runner.exe beside it (process_watch_win.pion). */
char *upkeep_exe_dir(int *length) {
    wchar_t *path = (wchar_t *)malloc(32768 * sizeof(wchar_t));
    if (!path) return NULL;
    DWORD n = GetModuleFileNameW(NULL, path, 32768);
    wchar_t *slash = n > 0 && n < 32768 ? wcsrchr(path, L'\\') : NULL;
    char *out = NULL;
    if (slash) {
        *slash = 0;
        int need = WideCharToMultiByte(CP_UTF8, 0, path, -1, NULL, 0, NULL, NULL);
        out = need > 0 ? (char *)malloc((size_t)need) : NULL;
        if (out && WideCharToMultiByte(CP_UTF8, 0, path, -1, out, need, NULL, NULL) <= 0) { free(out); out = NULL; }
        if (out && length) *length = (int)strlen(out);
    }
    free(path);
    return out;
}

/* POSIX env(1)'s front as the callers write it, Windows having no env program:
   `env [-i] [-u NAME]... [NAME=VALUE]... program args... [2>&1]`, the last word a shell's merging of errors. The
   program is found on the PATH it is given (else this process's) as an .exe, else an npm shim (.cmd, .bat), which
   runs under cmd.exe with words that need no quoting of cmd's. */
static int cmd_launch_env(char **argv, int argc, cmd_launch_t *l) {
    int clear = 0, i = 1;
    const char *unset[32];
    const char *set[32];
    int nu = 0, ns = 0;
    while (i < argc) {
        if (strcmp(argv[i], "-i") == 0) { clear = 1; ++i; }
        else if (strcmp(argv[i], "-u") == 0 && i + 1 < argc && nu < 32) { unset[nu++] = argv[i + 1]; i += 2; }
        else if (argv[i][0] != '=' && strchr(argv[i], '=') && ns < 32) { set[ns++] = argv[i++]; }
        else break;
    }
    if (i >= argc) return 0;
    if (argc - i >= 2 && strcmp(argv[argc - 1], "2>&1") == 0) { l->merge_err = 1; --argc; }

    /* The environment: this process's (none with -i), less what -u names and what is set, then what is set. */
    size_t cap = 1024, used = 0;
    wchar_t *block = (wchar_t *)malloc(cap * sizeof(wchar_t));
    wchar_t *wnames[64];
    int nn = 0;
    for (int k = 0; k < nu; ++k) wnames[nn++] = cmd_wide(unset[k]);
    for (int k = 0; k < ns; ++k) {
        wchar_t *w = cmd_wide(set[k]);
        if (w) { wchar_t *eq = wcschr(w, L'='); if (eq) *eq = 0; }
        wnames[nn++] = w;
    }
    for (int k = 0; k < nn; ++k) if (!wnames[k]) goto fail_env;
    if (!block) goto fail_env;
    wchar_t *mine = clear ? NULL : GetEnvironmentStringsW();
    for (wchar_t *e = mine; e && *e; e += wcslen(e) + 1) {
        int drop = 0;
        for (int k = 0; k < nn && !drop; ++k) drop = cmd_entry_named(e, wnames[k]);
        if (drop) continue;
        size_t n = wcslen(e) + 1;
        if (used + n + 1 > cap) {
            while (used + n + 1 > cap) cap *= 2;
            wchar_t *grown = (wchar_t *)realloc(block, cap * sizeof(wchar_t));
            if (!grown) { FreeEnvironmentStringsW(mine); goto fail_env; }
            block = grown;
        }
        memcpy(block + used, e, n * sizeof(wchar_t));
        used += n;
    }
    if (mine) FreeEnvironmentStringsW(mine);
    const char *path = NULL;
    for (int k = 0; k < ns; ++k) {
        if (_strnicmp(set[k], "PATH=", 5) == 0) path = set[k] + 5;
        wchar_t *w = cmd_wide(set[k]);
        if (!w) goto fail_env;
        size_t n = wcslen(w) + 1;
        if (used + n + 1 > cap) {
            while (used + n + 1 > cap) cap *= 2;
            wchar_t *grown = (wchar_t *)realloc(block, cap * sizeof(wchar_t));
            if (!grown) { free(w); goto fail_env; }
            block = grown;
        }
        memcpy(block + used, w, n * sizeof(wchar_t));
        used += n;
        free(w);
    }
    block[used++] = 0;
    if (used == 1) block[used++] = 0;
    for (int k = 0; k < nn; ++k) free(wnames[k]);
    l->env = block;

    /* The program. */
    const char *name = argv[i];
    char found[MAX_PATH * 3 + 1]; /* a MAX_PATH name in UTF-8 */
    found[0] = 0;
    if (strpbrk(name, "\\/:")) {
        if (strlen(name) >= sizeof found) return 0;
        strcpy(found, name);
    } else {
        /* UTF-8 throughout, looked at through the wide API (cmd_env_utf8, cmd_find_on). */
        char *own = path ? NULL : cmd_env_utf8("PATH");
        int on = cmd_find_on(path ? path : own ? own : "", name, found, sizeof found);
        free(own);
        if (!on) return 0;
    }
    size_t fl = strlen(found);
    int shim = fl > 4 && (_stricmp(found + fl - 4, ".cmd") == 0 || _stricmp(found + fl - 4, ".bat") == 0);
    if (!shim) {
        argv[i] = found;
        l->app = cmd_wide(found);
        l->line = cmd_build_wide_cmdline(argv + i, argc - i);
        return l->app && l->line;
    }
    /* cmd.exe /d /s /c ""<shim>" words": a word cmd would read anew (quotes, %, ^, &, |, <, >, !) is refused. */
    char *line = NULL;
    size_t len = 0, lcap = 0;
    if (strchr(found, '"') || strchr(found, '%') || !cmd_buf_append(&line, &len, &lcap, "cmd.exe /d /s /c \"\"", strlen("cmd.exe /d /s /c \"\"")) ||
        !cmd_buf_append(&line, &len, &lcap, found, fl) || !cmd_buf_append(&line, &len, &lcap, "\"", 1)) { free(line); return 0; }
    for (int k = i + 1; k < argc; ++k) {
        if (strpbrk(argv[k], "\"%^&|<>!\r\n") || !cmd_buf_append(&line, &len, &lcap, " ", 1) ||
            !cmd_buf_append(&line, &len, &lcap, argv[k], strlen(argv[k]))) { free(line); return 0; }
    }
    if (!cmd_buf_append(&line, &len, &lcap, "\"", 1)) { free(line); return 0; }
    wchar_t comspec[MAX_PATH];
    DWORD cn = GetEnvironmentVariableW(L"ComSpec", comspec, MAX_PATH);
    if (cn == 0 || cn >= MAX_PATH) {
        UINT sn = GetSystemDirectoryW(comspec, MAX_PATH - 9);
        if (sn == 0 || sn >= MAX_PATH - 9) { free(line); return 0; }
        wcscat(comspec, L"\\cmd.exe");
    }
    l->app = _wcsdup(comspec);
    l->line = cmd_wide(line);
    free(line);
    return l->app && l->line;

fail_env:
    for (int k = 0; k < nn; ++k) free(wnames[k]);
    free(block);
    return 0;
}

typedef struct {
    HANDLE hread;
    char *buf;
    int used;
    int cap;
    int err;
} win_pipe_reader_t;

static DWORD WINAPI win_pipe_reader_thread(LPVOID arg) {
    win_pipe_reader_t *r = (win_pipe_reader_t *)arg;
    char chunk[8192];
    for (;;) {
        DWORD got = 0;
        if (!ReadFile(r->hread, chunk, (DWORD)sizeof(chunk), &got, NULL)) {
            DWORD e = GetLastError();
            if (e != ERROR_BROKEN_PIPE && e != ERROR_PIPE_NOT_CONNECTED) {
                r->err = 1;
            }
            break;
        }
        if (got == 0) break;
        if ((int)got > (8 << 20) - r->used) {
            r->err = 1;
            break;
        }
        if (r->used + (int)got > r->cap) {
            int next = r->cap;
            while (r->used + (int)got > next) next *= 2;
            char *grown = (char *)realloc(r->buf, (size_t)next);
            if (!grown) {
                r->err = 1;
                break;
            }
            r->buf = grown;
            r->cap = next;
        }
        memcpy(r->buf + r->used, chunk, (size_t)got);
        r->used += (int)got;
    }
    return 0;
}

static char *run_command(const char *packed, int len, int argc,
                         const char *stdin_path, int cancel,
                         int timeout, int *size, int *probe_exit) {
    if (size) *size = 0;
    if (argc < 1 || len < argc || (cancel < 0 && !probe_exit) || !packed || !size) return NULL;
    char **argv = (char **)calloc((size_t)argc + 1, sizeof(*argv));
    char *out = NULL;
    if (!argv) return NULL;
    int pos = 0;
    for (int i = 0; i < argc; ++i) {
        if (pos >= len) goto done;
        argv[i] = (char *)packed + pos;
        const char *end = (const char *)memchr(argv[i], 0, (size_t)(len - pos));
        if (!end) goto done;
        pos = (int)(end - packed) + 1;
    }
    if (pos != len) goto done;

    SOCKET cancel_sock = (SOCKET)(uintptr_t)cancel;
    if (cancel >= 0) {
        WSAPOLLFD check;
        check.fd = cancel_sock;
        check.events = POLLRDNORM;
        check.revents = 0;
        if (WSAPoll(&check, 1, 0) != 0) goto done;
    }

    cmd_launch_t launch = { NULL, NULL, NULL, 0 };
    if (strcmp(argv[0], "env") == 0 ? !cmd_launch_env(argv, argc, &launch)
                                    : !(launch.line = cmd_build_wide_cmdline(argv, argc))) {
        cmd_launch_free(&launch);
        goto done;
    }

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) { cmd_launch_free(&launch); goto done; }
    {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, (DWORD)sizeof(jeli))) {
            CloseHandle(job);
            cmd_launch_free(&launch);
            goto done;
        }
    }

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = (DWORD)sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE out_read = NULL, out_write = NULL;
    if (!CreatePipe(&out_read, &out_write, &sa, 0)) {
        CloseHandle(job);
        cmd_launch_free(&launch);
        goto done;
    }
    (void)SetHandleInformation(out_read, HANDLE_FLAG_INHERIT, 0);

    HANDLE std_in = INVALID_HANDLE_VALUE;
    if (stdin_path && stdin_path[0]) {
        wchar_t *wpath = cmd_wide(stdin_path);
        if (wpath) {
            std_in = CreateFileW(
                wpath,
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                &sa,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                NULL);
            free(wpath);
        }
    } else {
        std_in = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
    }
    HANDLE nul_err = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
    if (std_in == INVALID_HANDLE_VALUE || nul_err == INVALID_HANDLE_VALUE) {
        if (std_in != INVALID_HANDLE_VALUE) CloseHandle(std_in);
        if (nul_err != INVALID_HANDLE_VALUE) CloseHandle(nul_err);
        CloseHandle(out_read);
        CloseHandle(out_write);
        CloseHandle(job);
        cmd_launch_free(&launch);
        goto done;
    }

    SIZE_T attr_size = 0;
    (void)InitializeProcThreadAttributeList(NULL, 1, 0, &attr_size);
    LPPROC_THREAD_ATTRIBUTE_LIST attr_list = (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(attr_size ? attr_size : 64);
    HANDLE inherit_handles[3] = { std_in, out_write, nul_err };
    BOOL attr_ok = attr_list != NULL &&
        InitializeProcThreadAttributeList(attr_list, 1, 0, &attr_size) &&
        UpdateProcThreadAttribute(
            attr_list,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            inherit_handles,
            sizeof(inherit_handles),
            NULL,
            NULL);

    STARTUPINFOEXW si;
    memset(&si, 0, sizeof(si));
    si.StartupInfo.cb = (DWORD)(attr_ok ? sizeof(STARTUPINFOEXW) : sizeof(STARTUPINFOW));
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = std_in;
    si.StartupInfo.hStdOutput = out_write;
    si.StartupInfo.hStdError = (launch.merge_err || probe_exit) ? out_write : nul_err;
    si.lpAttributeList = attr_ok ? attr_list : NULL;

    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    DWORD flags = CREATE_NO_WINDOW | CREATE_SUSPENDED | (attr_ok ? EXTENDED_STARTUPINFO_PRESENT : 0);
    if (launch.env) flags |= CREATE_UNICODE_ENVIRONMENT;
    BOOL created = CreateProcessW(launch.app, launch.line, NULL, NULL, TRUE, flags, launch.env, NULL, &si.StartupInfo, &pi);
    DWORD spawn_err = created ? 0 : GetLastError();

    if (attr_ok) DeleteProcThreadAttributeList(attr_list);
    free(attr_list);
    cmd_launch_free(&launch);
    CloseHandle(std_in);
    CloseHandle(nul_err);
    CloseHandle(out_write);

    if (!created) {
        if (spawn_err == ERROR_FILE_NOT_FOUND || spawn_err == ERROR_PATH_NOT_FOUND) *size = -2;
        CloseHandle(out_read);
        CloseHandle(job);
        goto done;
    }

    if (!AssignProcessToJobObject(job, pi.hProcess) || ResumeThread(pi.hThread) == (DWORD)-1) {
        TerminateProcess(pi.hProcess, 1);
        TerminateJobObject(job, 1);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        CloseHandle(out_read);
        CloseHandle(job);
        goto done;
    }
    CloseHandle(pi.hThread);

    win_pipe_reader_t reader;
    reader.hread = out_read;
    reader.cap = 4096;
    reader.used = 0;
    reader.err = 0;
    reader.buf = (char *)malloc((size_t)reader.cap);
    HANDLE hreader = reader.buf ? CreateThread(NULL, 0, win_pipe_reader_thread, &reader, 0, NULL) : NULL;
    WSAEVENT cancel_ev = cancel >= 0 ? WSACreateEvent() : WSA_INVALID_EVENT;
    if (!hreader || (cancel >= 0 && cancel_ev == WSA_INVALID_EVENT)) {
        TerminateJobObject(job, 1);
        if (hreader) {
            (void)CancelSynchronousIo(hreader);
            WaitForSingleObject(hreader, INFINITE);
            CloseHandle(hreader);
        }
        if (cancel_ev != WSA_INVALID_EVENT) WSACloseEvent(cancel_ev);
        free(reader.buf);
        CloseHandle(pi.hProcess);
        CloseHandle(out_read);
        CloseHandle(job);
        goto done;
    }

    if (cancel >= 0) (void)WSAEventSelect(cancel_sock, cancel_ev, FD_READ | FD_CLOSE);

    int proc_done = 0;
    int read_done = 0;
    int aborted = 0;
    ULONGLONG until = GetTickCount64() + (ULONGLONG)(timeout > 0 ? timeout : 0);

    while (!proc_done || !read_done) {
        ULONGLONG now = GetTickCount64();
        if (now >= until) { aborted = 1; break; }
        DWORD left = (DWORD)(until - now);
        HANDLE waits[3];
        int kinds[3]; /* 0 = proc, 1 = reader, 2 = cancel */
        DWORD nwaits = 0;
        if (!proc_done) { waits[nwaits] = pi.hProcess; kinds[nwaits++] = 0; }
        if (!read_done) { waits[nwaits] = hreader; kinds[nwaits++] = 1; }
        if (cancel >= 0) { waits[nwaits] = cancel_ev; kinds[nwaits++] = 2; }

        DWORD wr = WaitForMultipleObjects(nwaits, waits, FALSE, left);
        if (wr >= WAIT_OBJECT_0 && wr < WAIT_OBJECT_0 + nwaits) {
            int k = kinds[wr - WAIT_OBJECT_0];
            if (k == 0) {
                proc_done = 1;
            } else if (k == 1) {
                read_done = 1;
                if (reader.err) { aborted = 1; break; }
            } else {
                aborted = 1;
                break;
            }
        } else {
            aborted = 1;
            break;
        }
    }

    if (cancel >= 0) {
        (void)WSAEventSelect(cancel_sock, NULL, 0);
        WSACloseEvent(cancel_ev);
    }

    if (aborted) {
        TerminateJobObject(job, 1);
        (void)CancelSynchronousIo(hreader);
        WaitForSingleObject(hreader, INFINITE);
        WaitForSingleObject(pi.hProcess, 5000);
    } else if (!reader.err) {
        DWORD code = 1;
        if (GetExitCodeProcess(pi.hProcess, &code)) {
            int exit_code = (int)(code <= 2147482647U ? code : 2147482647U);
            if (probe_exit) *probe_exit = exit_code;
            if (code == 0 || probe_exit) {
                out = reader.buf;
                reader.buf = NULL;
                *size = reader.used;
            } else {
                *size = -1000 - exit_code;
            }
        }
    }

    free(reader.buf);
    CloseHandle(hreader);
    CloseHandle(pi.hProcess);
    CloseHandle(out_read);
    CloseHandle(job);

done:
    free(argv);
    return out;
}


int upkeep_child_exited_nowait(int pid) {
    (void)pid;
    return -1;
}

#else
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#ifdef __APPLE__
#include <sys/event.h>
#else
#include <sys/syscall.h>
#endif
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
static int64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int make_cloexec_pipe(int pipes[2]) {
#ifdef __APPLE__
    if (pipe(pipes) != 0) return -1;
    if (fcntl(pipes[0], F_SETFD, FD_CLOEXEC) < 0 || fcntl(pipes[1], F_SETFD, FD_CLOEXEC) < 0) {
        close(pipes[0]);
        close(pipes[1]);
        return -1;
    }
    return 0;
#else
    return pipe2(pipes, O_CLOEXEC);
#endif
}

// Returns >= 0 fd pollable for process exit, -2 if already exited (ESRCH), -1 on error.
static int open_exit_watch(pid_t pid) {
#ifdef __APPLE__
    int kq = kqueue();
    if (kq < 0) return -1;
    if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(kq); return -1; }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
        int gone = errno == ESRCH;
        close(kq);
        return gone ? -2 : -1;
    }
    return kq;
#else
    int fd = (int)syscall(SYS_pidfd_open, pid, 0);
    return fd < 0 && errno == ESRCH ? -2 : fd;
#endif
}

// argv entries are NUL-terminated inside a length-delimited buffer.
static char *run_command(const char *packed, int len, int argc,
                         const char *stdin_path, int cancel,
                         int timeout, int *size, int *probe_exit) {
    if (size) *size = 0;
    if (argc < 1 || len < argc || (cancel < 0 && !probe_exit) || !packed || !size) return NULL;
    char **argv = calloc((size_t)argc + 1, sizeof(*argv));
    char *out = NULL;
    if (!argv) return NULL;
    int pos = 0;
    for (int i = 0; i < argc; ++i) {
        if (pos >= len) goto done;
        argv[i] = (char *)packed + pos;
        const char *end = memchr(argv[i], 0, (size_t)(len-pos));
        if (!end) goto done;
        pos = (int)(end - packed) + 1;
    }
    if (pos != len) goto done;
    struct pollfd check = { cancel, POLLIN, 0 };
    if (cancel >= 0 && poll(&check, 1, 0) != 0) goto done;
    int pipes[2];
    if (make_cloexec_pipe(pipes) != 0) goto done;
    int in_fd = -1;
    if (stdin_path && stdin_path[0]) {
        in_fd = open(stdin_path, O_RDONLY | O_CLOEXEC);
        if (in_fd < 0) goto pipes_done;
    }
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    if (posix_spawn_file_actions_init(&fa)) goto in_done;
    if (posix_spawnattr_init(&attr)) goto fa_done;
    pid_t pid;
    // A session of its own, as Node's `detached: true`: an interactive shell (`zsh -i`) under a station started
    // from a terminal would otherwise take that terminal's foreground and stop on SIGTTOU/SIGTTIN until killed.
    // Its process group is its pid either way, so kill(-pid) still ends all it started.
#ifdef POSIX_SPAWN_SETSID
    short spawn_flags = POSIX_SPAWN_SETSID;
#else
    short spawn_flags = POSIX_SPAWN_SETPGROUP;
#endif
#ifdef __APPLE__
    spawn_flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
    int stdin_action = in_fd >= 0
        ? posix_spawn_file_actions_adddup2(&fa, in_fd, STDIN_FILENO)
        : posix_spawn_file_actions_addopen(&fa, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    if (posix_spawn_file_actions_adddup2(&fa, pipes[1], 1) ||
        (probe_exit ? posix_spawn_file_actions_adddup2(&fa, pipes[1], STDERR_FILENO)
                    : posix_spawn_file_actions_addopen(&fa, STDERR_FILENO, "/dev/null", O_WRONLY, 0)) ||
        stdin_action ||
        posix_spawnattr_setflags(&attr, spawn_flags)
#ifndef POSIX_SPAWN_SETSID
        || posix_spawnattr_setpgroup(&attr, 0)
#endif
    ) goto attr_done;
    int spawn_rc = posix_spawnp(&pid, argv[0], &fa, &attr, argv, environ);
    if (in_fd >= 0) { close(in_fd); in_fd = -1; }
    if (spawn_rc != 0) {
        if (spawn_rc == ENOENT) *size = -2;
        goto attr_done;
    }
    close(pipes[1]); pipes[1] = -1;
    int exitfd = open_exit_watch(pid);
    if (exitfd == -1) goto reap;
    struct pollfd fds[] = {{pipes[0], POLLIN, 0}, {exitfd >= 0 ? exitfd : -1, POLLIN, 0}, {cancel, POLLIN, 0}};
    int used = 0, cap = 4096, status = 0;
    char *buffer = malloc(cap);
    const int64_t until = mono_ms() + timeout;
    while (buffer) {
        int64_t left = until - mono_ms();
        if (left <= 0) break;
        int n = poll(fds, 3, (int)left);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0 || fds[2].revents) break;
        if (fds[0].revents) {
            char chunk[8192];
            ssize_t got = read(pipes[0], chunk, sizeof chunk);
            if (got < 0 && errno == EINTR) continue;
            if (got < 0 || got > (8<<20)-used) break;
            if (got == 0) { fds[0].fd = -1; }
            else {
                if (used+got > cap) {
                    while (used+got > cap) cap *= 2;
                    char *grown = realloc(buffer,cap);
                    if (!grown) break;
                    buffer = grown;
                }
                memcpy(buffer+used,chunk,(size_t)got); used += (int)got;
            }
        }
        if (fds[1].revents) fds[1].fd = -1;
        if (fds[0].fd < 0 && fds[1].fd < 0) {
            pid_t r;
            do { r = waitpid(pid,&status,0); } while (r < 0 && errno == EINTR);
            if (r == pid && WIFEXITED(status)) {
                int code = WEXITSTATUS(status);
                if (probe_exit) *probe_exit = code;
                if (code == 0 || probe_exit) {
                    out = buffer; buffer = NULL; *size = used;
                }
            }
            pid = -1;
            break;
        }
    }
    free(buffer);
    if (exitfd >= 0) close(exitfd);
reap:
    if (pid > 0) {
        kill(-pid,SIGKILL);
        while (waitpid(pid,NULL,0) < 0 && errno == EINTR) {}
    }
attr_done:
    posix_spawnattr_destroy(&attr);
fa_done:
    posix_spawn_file_actions_destroy(&fa);
in_done:
    if (in_fd >= 0) close(in_fd);
pipes_done:
    close(pipes[0]); if (pipes[1] >= 0) close(pipes[1]);
done:
    free(argv);
    return out;
}


/* (Windows' alone: machine_logins.pion reads the C runtime's environment and the file system here, process_watch_win.pion
   the directory of the executable) */
char *upkeep_env(const char *name, int *length) {
    (void)name;
    (void)length;
    return NULL;
}

int upkeep_program_on(const char *path, const char *name) {
    (void)path;
    (void)name;
    return 0;
}

char *upkeep_exe_dir(int *length) {
    (void)length;
    return NULL;
}

/* Non-blocking, non-reaping check via waitid(WNOWAIT): returns 1 if pid exited/terminated
   (keeping its kernel entry & pgid locked until the caller finishes signaling -pgid and reaps it),
   0 if still running (never treating macOS CLD_STOPPED / CLD_CONTINUED as exit), or -1 on error. */
int upkeep_child_exited_nowait(int pid) {
    if (pid <= 0) return -1;
    siginfo_t si;
    for (;;) {
        memset(&si, 0, sizeof(si));
        int rc = waitid(P_PID, (id_t)pid, &si, WEXITED | WNOHANG | WNOWAIT);
        if (rc == 0) {
            if (si.si_pid == (pid_t)pid &&
                (si.si_code == CLD_EXITED || si.si_code == CLD_KILLED || si.si_code == CLD_DUMPED)) {
                return 1;
            }
            return 0;
        }
        if (errno == EINTR) continue;
        return -1;
    }
}
#endif

char *upkeep_command_stdin(const char *packed, int len, int argc,
                           const char *stdin_path, int cancel,
                           int timeout, int *size) {
    return run_command(packed, len, argc, stdin_path, cancel, timeout, size, NULL);
}

char *upkeep_command(const char *packed, int len, int argc, int cancel,
                     int timeout, int *size) {
    return upkeep_command_stdin(packed, len, argc, NULL, cancel, timeout, size);
}

/* The deletion worker has no World or cancel subscription. Give its local Git
   query the same deadline and retain the diagnostic on a normal nonzero exit. */
char *upkeep_git_query(const char *packed, int len, int argc, int timeout,
                       int *size, int *exit_code) {
    *exit_code = -1;
    return run_command(packed, len, argc, NULL, -1, timeout, size, exit_code);
}
