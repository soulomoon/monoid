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
    for (int i = 0; i < argc && at < size; i++) {
        while (at < size && raw[at] != '\0') at++;
        at++;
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
    snprintf(path, sizeof path, "/proc/%d/environ", pid);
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
