#define _GNU_SOURCE
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>

typedef LONG (NTAPI *nt_query_info_proc_fn)(HANDLE, ULONG, PVOID, ULONG, PULONG);

typedef struct {
    ULONG_PTR Reserved1;
    PVOID PebBaseAddress;
    ULONG_PTR Reserved2[2];
    ULONG_PTR UniqueProcessId;
    ULONG_PTR Reserved3;
} win_pbi_t;

typedef struct {
    USHORT Length;
    USHORT MaximumLength;
    DWORD Pad;
    PVOID Buffer;
} win_unicode_str_t;

/* Reads another same-user 64-bit process's environment (`what` 0) or CWD (`what` 1) from its PEB. */
int host_proc_said(int pid, int what, char *buf, int cap) {
    if (pid <= 1 || !buf || cap <= 0 || (what != 0 && what != 1)) return -1;
#if !defined(_WIN64)
    return -1;
#else
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) return -1;
    nt_query_info_proc_fn nt_query = NULL;
    {
        FARPROC fp = GetProcAddress(ntdll, "NtQueryInformationProcess");
        if (!fp) return -1;
        memcpy(&nt_query, &fp, sizeof(nt_query));
    }
    HANDLE hproc = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, (DWORD)pid);
    if (!hproc) return -1;
    wchar_t img[MAX_PATH];
    DWORD img_len = (DWORD)(sizeof(img) / sizeof(img[0]));
    if (!QueryFullProcessImageNameW(hproc, 0, img, &img_len)) {
        CloseHandle(hproc);
        return -1;
    }
    win_pbi_t pbi;
    memset(&pbi, 0, sizeof(pbi));
    ULONG ret_len = 0;
    if (nt_query(hproc, 0 /* ProcessBasicInformation */, &pbi, (ULONG)sizeof(pbi), &ret_len) < 0 ||
        !pbi.PebBaseAddress) {
        CloseHandle(hproc);
        return -1;
    }
    PVOID proc_params = NULL;
    SIZE_T got = 0;
    /* 64-bit PEB.ProcessParameters is at offset 0x20. */
    if (!ReadProcessMemory(hproc, (const char *)pbi.PebBaseAddress + 0x20, &proc_params, sizeof(proc_params), &got) ||
        got != sizeof(proc_params) || !proc_params) {
        CloseHandle(hproc);
        return -1;
    }

    if (what == 1) {
        /* 64-bit RTL_USER_PROCESS_PARAMETERS.CurrentDirectory.DosPath is at offset 0x38. */
        win_unicode_str_t cwd_us;
        memset(&cwd_us, 0, sizeof(cwd_us));
        if (!ReadProcessMemory(hproc, (const char *)proc_params + 0x38, &cwd_us, sizeof(cwd_us), &got) ||
            got != sizeof(cwd_us) || !cwd_us.Buffer || cwd_us.Length == 0 || (cwd_us.Length & 1u) != 0) {
            CloseHandle(hproc);
            return -1;
        }
        int wchars = (int)(cwd_us.Length / 2);
        wchar_t *wbuf = (wchar_t *)malloc((size_t)wchars * sizeof(wchar_t));
        if (!wbuf) { CloseHandle(hproc); return -1; }
        BOOL ok = ReadProcessMemory(hproc, cwd_us.Buffer, wbuf, cwd_us.Length, &got) && got == cwd_us.Length;
        CloseHandle(hproc);
        if (!ok) { free(wbuf); return -1; }
        while (wchars > 3 && (wbuf[wchars - 1] == L'\\' || wbuf[wchars - 1] == L'/')) wchars--;
        int ulen = WideCharToMultiByte(CP_UTF8, 0, wbuf, wchars, buf, cap, NULL, NULL);
        free(wbuf);
        return ulen > 0 ? ulen : -1;
    }

    /* what == 0: 64-bit RTL_USER_PROCESS_PARAMETERS.Environment is at offset 0x80. */
    PVOID env_ptr = NULL;
    if (!ReadProcessMemory(hproc, (const char *)proc_params + 0x80, &env_ptr, sizeof(env_ptr), &got) ||
        got != sizeof(env_ptr) || !env_ptr) {
        CloseHandle(hproc);
        return -1;
    }
    size_t max_wchars = 262144; /* 512 KiB UTF-16 cap */
    wchar_t *wenv = (wchar_t *)malloc(max_wchars * sizeof(wchar_t));
    if (!wenv) { CloseHandle(hproc); return -1; }
    size_t wlen = 0;
    int found_end = 0;
    while (wlen < max_wchars) {
        size_t chunk_w = 2048;
        if (chunk_w > max_wchars - wlen) chunk_w = max_wchars - wlen;
        SIZE_T chunk_b = chunk_w * sizeof(wchar_t);
        got = 0;
        if (!ReadProcessMemory(hproc, (const char *)env_ptr + wlen * sizeof(wchar_t), wenv + wlen, chunk_b, &got)) {
            if (got < sizeof(wchar_t)) break;
        }
        size_t read_w = got / sizeof(wchar_t);
        if (read_w == 0) break;
        size_t scan_start = wlen > 0 ? wlen - 1 : 0;
        wlen += read_w;
        for (size_t i = scan_start; i + 1 < wlen; ++i) {
            if (wenv[i] == 0 && wenv[i + 1] == 0) {
                wlen = i + 2;
                found_end = 1;
                break;
            }
        }
        if (found_end) break;
    }
    CloseHandle(hproc);
    if (!found_end) { free(wenv); return -1; }

    int out = 0;
    size_t pos = 0;
    while (pos < wlen && wenv[pos] != 0) {
        size_t start = pos;
        while (pos < wlen && wenv[pos] != 0) pos++;
        int slen = (int)(pos - start);
        if (slen > 0) {
            int need = WideCharToMultiByte(CP_UTF8, 0, wenv + start, slen, NULL, 0, NULL, NULL);
            if (need <= 0 || out + need + 1 > cap) { free(wenv); return -1; }
            int wrote = WideCharToMultiByte(CP_UTF8, 0, wenv + start, slen, buf + out, cap - out - 1, NULL, NULL);
            if (wrote != need) { free(wenv); return -1; }
            out += wrote;
            buf[out++] = '\0';
        }
        if (pos < wlen) pos++;
    }
    free(wenv);
    return out;
#endif
}

#else
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>

#ifdef __APPLE__
#include <libproc.h>
#include <sys/proc.h>
#include <sys/sysctl.h>
#endif

/* What a process of this user's runs as, for taking up an agent a station before left: its environment
 * (`NAME=value\0` each, `what` 0) or its working directory (`what` 1), copied into `buf`. Returns the length, or -1
 * where the system does not say it. Linux reads /proc; macOS asks the kernel (KERN_PROCARGS2, PROC_PIDVNODEPATHINFO). */
int host_proc_said(int pid, int what, char *buf, int cap) {
    if (pid <= 1 || cap <= 0) return -1;
#ifdef __APPLE__
    if (what == 1) {
        struct proc_vnodepathinfo vpi;
        if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &vpi, (int)sizeof vpi) != (int)sizeof vpi) return -1;
        size_t n = strnlen(vpi.pvi_cdir.vip_path, sizeof vpi.pvi_cdir.vip_path);
        if ((int)n > cap) return -1;
        memcpy(buf, vpi.pvi_cdir.vip_path, n);
        return (int)n;
    }
    int mib[3] = { CTL_KERN, KERN_PROCARGS2, pid };
    size_t size = 0;
    if (sysctl(mib, 3, NULL, &size, NULL, 0) < 0 || size < sizeof(int)) return -1;
    char *raw = malloc(size);
    if (raw == NULL) return -1;
    if (sysctl(mib, 3, raw, &size, NULL, 0) < 0 || size < sizeof(int)) { free(raw); return -1; }
    /* argc, the executable's path, padding, argv[argc], then the environment, each NUL-ended */
    int argc;
    memcpy(&argc, raw, sizeof argc);
    size_t at = sizeof argc;
    while (at < size && raw[at] != '\0') at++;
    while (at < size && raw[at] == '\0') at++;
    size_t argv_at = at;
    for (int i = 0; i < argc && at < size; i++) {
        while (at < size && raw[at] != '\0') at++;
        at++;
    }
    if (what == 2) {
        if (at > size || at - argv_at > (size_t)cap) { free(raw); return -1; }
        memcpy(buf, raw + argv_at, at - argv_at);
        free(raw);
        return (int)(at - argv_at);
    }
    /* (the environment after argv, past any padding) */
    while (at < size && raw[at] == '\0') at++;
    int out = 0;
    while (at < size && raw[at] != '\0') {
        size_t n = strnlen(raw + at, size - at);
        if (out + (int)n + 1 > cap) { free(raw); return -1; }
        memcpy(buf + out, raw + at, n);
        out += (int)n;
        buf[out++] = '\0';
        at += n + 1;
    }
    free(raw);
    return out;
#else
    char path[64];
    if (what == 1) {
        snprintf(path, sizeof path, "/proc/%d/cwd", pid);
        ssize_t n = readlink(path, buf, (size_t)cap);
        return n < 0 || n >= cap ? -1 : (int)n;
    }
    if (what == 2) {
        snprintf(path, sizeof path, "/proc/%d/cmdline", pid);
    } else if (what == 0) {
        snprintf(path, sizeof path, "/proc/%d/environ", pid);
    } else {
        return -1;
    }
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    int out = 0;
    for (;;) {
        if (out >= cap) { close(fd); return -1; }
        ssize_t n = read(fd, buf + out, (size_t)(cap - out));
        if (n < 0) { if (errno == EINTR) continue; close(fd); return -1; }
        if (n == 0) break;
        out += (int)n;
    }
    close(fd);
    return out;
#endif
}
#endif

int host_proc_self_pid(void) {
#ifdef _WIN32
    return (int)GetCurrentProcessId();
#else
    return (int)getpid();
#endif
}

int host_proc_is_live(int pid) {
    if (pid <= 1) return 0;
#ifdef _WIN32
    HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)pid);
    if (!process) return 0;
    DWORD state = WaitForSingleObject(process, 0);
    CloseHandle(process);
    return state == WAIT_TIMEOUT;
#elif defined(__APPLE__)
    struct proc_bsdinfo info;
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof info) == (int)sizeof info &&
        info.pbi_status != SZOMB;
#else
    char path[64], stat[4096];
    snprintf(path, sizeof path, "/proc/%d/stat", pid);
    FILE *file = fopen(path, "r");
    if (!file) return 0;
    size_t len = fread(stat, 1, sizeof stat - 1, file);
    fclose(file);
    stat[len] = '\0';
    char *comm_end = strrchr(stat, ')');
    return comm_end && comm_end[1] == ' ' && comm_end[2] != '\0' &&
        comm_end[2] != 'Z' && comm_end[2] != 'X' && comm_end[2] != 'x';
#endif
}

static int ascii_lower_byte(unsigned char c) {
    return (c >= 'A' && c <= 'Z') ? (int)(c + ('a' - 'A')) : (int)c;
}

static int win_is_space(char c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

static int win_is_sep(char c) {
    return c == '/' || c == '\\';
}

/* Compares two Windows paths case-insensitively with '/' and '\' treated equivalently
 * and trailing separators trimmed (preserving drive roots like C:\ or root /). */
static int win_paths_equal(const char *a, const char *b) {
    size_t alen = strlen(a);
    size_t blen = strlen(b);
    while (alen > 1 && win_is_sep(a[alen - 1])) {
        if (alen == 3 && ((a[0] >= 'A' && a[0] <= 'Z') || (a[0] >= 'a' && a[0] <= 'z')) && a[1] == ':') break;
        alen--;
    }
    while (blen > 1 && win_is_sep(b[blen - 1])) {
        if (blen == 3 && ((b[0] >= 'A' && b[0] <= 'Z') || (b[0] >= 'a' && b[0] <= 'z')) && b[1] == ':') break;
        blen--;
    }
    size_t i = 0, j = 0;
    /* Preserve leading UNC double-separator difference. */
    int a_unc = (alen >= 2 && win_is_sep(a[0]) && win_is_sep(a[1]));
    int b_unc = (blen >= 2 && win_is_sep(b[0]) && win_is_sep(b[1]));
    if (a_unc != b_unc) return 0;
    if (a_unc) { i = 2; j = 2; }
    while (i < alen && j < blen) {
        if (win_is_sep(a[i]) && win_is_sep(b[j])) {
            while (i < alen && win_is_sep(a[i])) i++;
            while (j < blen && win_is_sep(b[j])) j++;
            continue;
        }
        if (ascii_lower_byte((unsigned char)a[i]) != ascii_lower_byte((unsigned char)b[j])) return 0;
        i++;
        j++;
    }
    return i == alen && j == blen;
}

static int win_is_inspect_tool(const char *argv0) {
    const char *base = argv0;
    for (const char *p = argv0; *p; ++p) {
        if (win_is_sep(*p)) base = p + 1;
    }
    char lower[32];
    size_t n = 0;
    for (const char *p = base; *p && n + 1 < sizeof(lower); ++p) {
        lower[n++] = (char)ascii_lower_byte((unsigned char)*p);
    }
    lower[n] = '\0';
    if (n > 4 && strcmp(lower + n - 4, ".exe") == 0) {
        lower[n - 4] = '\0';
    }
    return strcmp(lower, "ps") == 0 || strcmp(lower, "pgrep") == 0 || strcmp(lower, "pkill") == 0 ||
           strcmp(lower, "grep") == 0 || strcmp(lower, "egrep") == 0 || strcmp(lower, "fgrep") == 0 ||
           strcmp(lower, "rg") == 0;
}

static int win_arg_matches(const char *arg, const char *wanted) {
    static const char prefix[] = "--user-data-dir=";
    const size_t plen = sizeof(prefix) - 1;
    if (strncmp(wanted, prefix, plen) == 0) {
        if (strlen(arg) <= plen) return 0;
        for (size_t i = 0; i < plen; ++i) {
            if (ascii_lower_byte((unsigned char)arg[i]) != (int)prefix[i]) return 0;
        }
        return win_paths_equal(arg + plen, wanted + plen);
    }
    return strcmp(arg, wanted) == 0;
}

/* Parses a Windows command line per CommandLineToArgvW rules and checks whether any
 * argument after argv[0] matches `wanted` (normalizing `--user-data-dir=` paths on Windows). */
int host_win_cmdline_has_arg(const char *cmdline, const char *wanted) {
    if (!cmdline || !*cmdline || !wanted || !*wanted) return 0;
    size_t cap = strlen(cmdline) + 1;
    char *tok = (char *)malloc(cap);
    if (!tok) return 0;
    const char *p = cmdline;
    int arg_index = 0;
    int found = 0;
    while (*p) {
        while (*p && win_is_space(*p)) p++;
        if (!*p) break;
        size_t len = 0;
        int in_quote = 0;
        while (*p) {
            if (!in_quote && win_is_space(*p)) break;
            if (*p == '\\') {
                size_t bs = 0;
                while (*p == '\\') { bs++; p++; }
                if (*p == '"') {
                    for (size_t k = 0; k < bs / 2; ++k) tok[len++] = '\\';
                    if ((bs & 1u) != 0) {
                        tok[len++] = '"';
                        p++;
                    } else {
                        in_quote = !in_quote;
                        p++;
                    }
                } else {
                    for (size_t k = 0; k < bs; ++k) tok[len++] = '\\';
                }
            } else if (*p == '"') {
                if (in_quote && p[1] == '"') {
                    tok[len++] = '"';
                    p += 2;
                } else {
                    in_quote = !in_quote;
                    p++;
                }
            } else {
                tok[len++] = *p++;
            }
        }
        tok[len] = '\0';
        if (arg_index == 0) {
            if (win_is_inspect_tool(tok)) {
                free(tok);
                return 0;
            }
        } else if (win_arg_matches(tok, wanted)) {
            found = 1;
            break;
        }
        arg_index++;
    }
    free(tok);
    return found;
}

/* Verify exactly one argument without handing argv (which can contain credentials) to the caller. */
int host_proc_has_arg(int pid, const char *wanted) {
    if (pid <= 1 || !wanted || !*wanted) return 0;
#ifdef _WIN32
#if !defined(_WIN64)
    (void)pid;
    (void)wanted;
    return 0;
#else
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) return 0;
    nt_query_info_proc_fn nt_query = NULL;
    {
        FARPROC fp = GetProcAddress(ntdll, "NtQueryInformationProcess");
        if (!fp) return 0;
        memcpy(&nt_query, &fp, sizeof(nt_query));
    }
    HANDLE hproc = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, (DWORD)pid);
    if (!hproc) return 0;
    win_pbi_t pbi;
    memset(&pbi, 0, sizeof(pbi));
    ULONG ret_len = 0;
    if (nt_query(hproc, 0 /* ProcessBasicInformation */, &pbi, (ULONG)sizeof(pbi), &ret_len) < 0 ||
        !pbi.PebBaseAddress) {
        CloseHandle(hproc);
        return 0;
    }
    PVOID proc_params = NULL;
    SIZE_T got = 0;
    if (!ReadProcessMemory(hproc, (const char *)pbi.PebBaseAddress + 0x20, &proc_params, sizeof(proc_params), &got) ||
        got != sizeof(proc_params) || !proc_params) {
        CloseHandle(hproc);
        return 0;
    }
    /* 64-bit RTL_USER_PROCESS_PARAMETERS.CommandLine is at offset 0x70. */
    win_unicode_str_t cmd_us;
    memset(&cmd_us, 0, sizeof(cmd_us));
    if (!ReadProcessMemory(hproc, (const char *)proc_params + 0x70, &cmd_us, sizeof(cmd_us), &got) ||
        got != sizeof(cmd_us) || !cmd_us.Buffer || cmd_us.Length == 0 || (cmd_us.Length & 1u) != 0) {
        CloseHandle(hproc);
        return 0;
    }
    int wchars = (int)(cmd_us.Length / 2);
    wchar_t *wbuf = (wchar_t *)malloc((size_t)wchars * sizeof(wchar_t));
    if (!wbuf) { CloseHandle(hproc); return 0; }
    BOOL ok = ReadProcessMemory(hproc, cmd_us.Buffer, wbuf, cmd_us.Length, &got) && got == cmd_us.Length;
    CloseHandle(hproc);
    if (!ok) { free(wbuf); return 0; }
    int need = WideCharToMultiByte(CP_UTF8, 0, wbuf, wchars, NULL, 0, NULL, NULL);
    if (need <= 0) { free(wbuf); return 0; }
    char *utf8 = (char *)malloc((size_t)need + 1);
    if (!utf8) { free(wbuf); return 0; }
    int wrote = WideCharToMultiByte(CP_UTF8, 0, wbuf, wchars, utf8, need, NULL, NULL);
    free(wbuf);
    if (wrote != need) { free(utf8); return 0; }
    utf8[need] = '\0';
    int found = host_win_cmdline_has_arg(utf8, wanted);
    free(utf8);
    return found;
#endif
#elif defined(__APPLE__)
    char *args = malloc(65536);
    if (!args) return 0;
    int n = host_proc_said(pid, 2, args, 65536);
    int found = 0;
    if (n > 0 && args[n - 1] == '\0') {
        for (int i = 0; i < n; i += (int)strlen(args + i) + 1) {
            if (strcmp(args + i, wanted) == 0) { found = 1; break; }
        }
    }
    free(args);
    return found;
#else
    (void)pid;
    (void)wanted;
    return 0;
#endif
}
