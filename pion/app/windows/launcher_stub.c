// Thin Win32 GUI-subsystem stub launcher for immutable versioned slots (`<install_dir>\<exe>.exe`):
// Linked with the app's `app.res` (icon, `FILEVERSION`, `RCDATA "MBUI_ENV"`) so Start Menu / Desktop / pinned
// taskbar shortcuts stay pinned to `<install_dir>\<exe>.exe` across updates with zero console flash and zero
// Visual C++ redistributable dependency.
//
// Delegates launch to `<install_dir>\stillfail-updater.exe launch-slot --root <install_dir> --state-dir
// %LOCALAPPDATA%\<MBUI_APP_ID>\updater --exe <exe>.exe --initial-build <MBUI_BUILD> -- <original_args>`,
// which activates staged slots, runs the 20s health-gated trial watchdog, and automatically rolls back to the
// last-known-good slot on startup failure.
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#pragma comment(lib, "kernel32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(linker, "/SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup")

// Read NAME from this executable's embedded `RCDATA "MBUI_ENV"` resource (UTF-8 NAME=VALUE lines).
static int read_mbui_env(const wchar_t *name, wchar_t *out, size_t cap) {
  out[0] = 0;
  HRSRC r = FindResourceW(NULL, L"MBUI_ENV", MAKEINTRESOURCEW(10));
  HGLOBAL g = r ? LoadResource(NULL, r) : NULL;
  const char *p = g ? (const char *)LockResource(g) : NULL;
  int n = r ? (int)SizeofResource(NULL, r) : 0;
  if (!p || n <= 0) return 0;
  int wn = MultiByteToWideChar(CP_UTF8, 0, p, n, NULL, 0);
  if (wn <= 0) return 0;
  wchar_t *buf = (wchar_t *)calloc((size_t)wn + 1, sizeof(wchar_t));
  if (!buf) return 0;
  MultiByteToWideChar(CP_UTF8, 0, p, n, buf, wn);
  size_t klen = wcslen(name);
  int found = 0;
  for (wchar_t *line = buf; *line;) {
    wchar_t *end = wcschr(line, L'\n');
    size_t len = end ? (size_t)(end - line) : wcslen(line);
    while (len > 0 && (line[len - 1] == L'\r' || line[len - 1] == L' ')) len--;
    if (len > klen && !wcsncmp(line, name, klen) && line[klen] == L'=') {
      size_t vlen = len - klen - 1;
      if (vlen >= cap) vlen = cap - 1;
      memcpy(out, line + klen + 1, vlen * sizeof(wchar_t));
      out[vlen] = 0;
      found = 1;
      break;
    }
    line += (end ? (size_t)(end - line) + 1 : wcslen(line));
  }
  free(buf);
  return found;
}

// Read `"build":<positive-int>` from `<state_dir>\lkg.json` (used only if `stillfail-updater.exe` is missing).
static int read_lkg_build(const wchar_t *state_dir, wchar_t *out, size_t cap) {
  out[0] = 0;
  wchar_t p[MAX_PATH * 4];
  int n = _snwprintf(p, MAX_PATH * 4, L"%ls\\lkg.json", state_dir);
  if (n <= 0 || n >= MAX_PATH * 4) return 0;
  HANDLE h = CreateFileW(p, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return 0;
  char buf[1024];
  DWORD rd = 0;
  BOOL ok = ReadFile(h, buf, sizeof(buf) - 1, &rd, NULL);
  CloseHandle(h);
  if (!ok || rd == 0) return 0;
  buf[rd] = 0;
  const char *k = strstr(buf, "\"build\"");
  if (!k) return 0;
  k += 7;
  while (*k == ' ' || *k == '\t' || *k == '\r' || *k == '\n') k++;
  if (*k != ':') return 0;
  k++;
  while (*k == ' ' || *k == '\t' || *k == '\r' || *k == '\n') k++;
  size_t len = 0;
  while (k[len] >= '0' && k[len] <= '9') len++;
  if (len == 0 || len >= cap || (len == 1 && k[0] == '0')) return 0;
  for (size_t i = 0; i < len; i++) out[i] = (wchar_t)(unsigned char)k[i];
  out[len] = 0;
  return 1;
}

// Check that `<dir>\.updater-slot-verified` begins with `build=<build_s>` followed by LF/CR/EOF.
static int marker_matches_build(const wchar_t *marker_path, const wchar_t *build_s) {
  HANDLE h = CreateFileW(marker_path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return 0;
  char buf[128];
  DWORD rd = 0;
  BOOL ok = ReadFile(h, buf, sizeof(buf) - 1, &rd, NULL);
  CloseHandle(h);
  if (!ok || rd == 0) return 0;
  buf[rd] = 0;
  char prefix[96];
  size_t blen = wcslen(build_s);
  if (blen == 0 || blen > 32) return 0;
  memcpy(prefix, "build=", 6);
  for (size_t i = 0; i < blen; i++) {
    if (build_s[i] < L'0' || build_s[i] > L'9') return 0;
    prefix[6 + i] = (char)build_s[i];
  }
  size_t plen = 6 + blen;
  if (rd < plen || memcmp(buf, prefix, plen) != 0) return 0;
  return (rd == plen || buf[plen] == '\n' || buf[plen] == '\r') ? 1 : 0;
}

// Append a Win32-quoted argument to a dynamic command-line buffer.
static int append_quoted(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *arg) {
  size_t need = (*len) + wcslen(arg) * 2 + 8;
  if (need > *cap) {
    size_t ncap = (*cap) ? (*cap) * 2 : 1024;
    while (ncap < need) ncap *= 2;
    wchar_t *nb = (wchar_t *)realloc(*buf, ncap * sizeof(wchar_t));
    if (!nb) return 0;
    *buf = nb;
    *cap = ncap;
  }
  wchar_t *p = *buf + *len;
  if (*len > 0) *p++ = L' ';
  *p++ = L'"';
  size_t bs = 0;
  for (const wchar_t *s = arg; *s; s++) {
    if (*s == L'\\') {
      bs++;
    } else if (*s == L'"') {
      for (size_t i = 0; i < bs * 2 + 1; i++) *p++ = L'\\';
      *p++ = L'"';
      bs = 0;
    } else {
      for (size_t i = 0; i < bs; i++) *p++ = L'\\';
      bs = 0;
      *p++ = *s;
    }
  }
  for (size_t i = 0; i < bs * 2; i++) *p++ = L'\\';
  *p++ = L'"';
  *p = 0;
  *len = (size_t)(p - *buf);
  return 1;
}

int wmain(int argc, wchar_t **argv) {
  wchar_t self[MAX_PATH * 4];
  DWORD slen = GetModuleFileNameW(NULL, self, MAX_PATH * 4);
  if (slen == 0 || slen >= MAX_PATH * 4) return 1;
  wchar_t *sep = wcsrchr(self, L'\\');
  if (!sep) return 1;
  wchar_t exe_name[MAX_PATH];
  lstrcpynW(exe_name, sep + 1, MAX_PATH);
  *sep = 0;  // `self` is now `<install_dir>`

  wchar_t app_id[256] = L"", build_s[64] = L"";
  read_mbui_env(L"MBUI_APP_ID", app_id, 256);
  read_mbui_env(L"MBUI_BUILD", build_s, 64);

  wchar_t state_dir[MAX_PATH * 2] = L"";
  PWSTR local = NULL;
  if (app_id[0] && SUCCEEDED(SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, NULL, &local)) && local) {
    _snwprintf(state_dir, MAX_PATH * 2, L"%ls\\%ls\\updater", local, app_id);
    CoTaskMemFree(local);
  } else {
    _snwprintf(state_dir, MAX_PATH * 2, L"%ls\\state", self);
  }

  wchar_t updater[MAX_PATH * 4];
  _snwprintf(updater, MAX_PATH * 4, L"%ls\\stillfail-updater.exe", self);

  HANDLE h_out = GetStdHandle(STD_OUTPUT_HANDLE);
  DWORD ft = (h_out && h_out != INVALID_HANDLE_VALUE) ? GetFileType(h_out) : FILE_TYPE_UNKNOWN;
  BOOL redirected = (ft == FILE_TYPE_PIPE || ft == FILE_TYPE_DISK);

  wchar_t *cmd = NULL;
  size_t clen = 0, ccap = 0;
  const wchar_t *target_app = NULL;
  wchar_t work_dir[MAX_PATH * 4];
  wchar_t direct[MAX_PATH * 4];
  lstrcpynW(work_dir, self, MAX_PATH * 4);

  int cmd_ok = 1;
  if (GetFileAttributesW(updater) != INVALID_FILE_ATTRIBUTES) {
    target_app = updater;
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, updater);
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, L"launch-slot");
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, L"--root");
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, self);
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, L"--state-dir");
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, state_dir);
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, L"--exe");
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, exe_name);
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, L"--run-dir");
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, L"current");
    if (build_s[0]) {
      cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, L"--initial-build");
      cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, build_s);
    }
    if (argc > 1) {
      cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, L"--");
      for (int i = 1; i < argc; i++) cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, argv[i]);
    }
  } else {
    // Fallback if helper was removed externally: trust `lkg.json` so we never resurrect a quarantined
    // build left in `releases\current` or embedded in `MBUI_BUILD`. Only use `releases\current` when
    // its verified marker matches `lkg.json`; otherwise launch `releases\<lkg>\<exe>`, falling back to
    // embedded `MBUI_BUILD` only when `lkg.json` is unavailable.
    wchar_t lkg_build[64] = L"";
    wchar_t cur_marker[MAX_PATH * 4];
    int has_lkg = read_lkg_build(state_dir, lkg_build, 64);
    int dn = _snwprintf(direct, MAX_PATH * 4, L"%ls\\releases\\current\\%ls", self, exe_name);
    int mn = _snwprintf(cur_marker, MAX_PATH * 4, L"%ls\\releases\\current\\.updater-slot-verified", self);
    if (has_lkg && dn > 0 && dn < MAX_PATH * 4 && mn > 0 && mn < MAX_PATH * 4 &&
        GetFileAttributesW(direct) != INVALID_FILE_ATTRIBUTES &&
        marker_matches_build(cur_marker, lkg_build)) {
      target_app = direct;
    } else if (has_lkg) {
      dn = _snwprintf(direct, MAX_PATH * 4, L"%ls\\releases\\%ls\\%ls", self, lkg_build, exe_name);
      if (dn > 0 && dn < MAX_PATH * 4 && GetFileAttributesW(direct) != INVALID_FILE_ATTRIBUTES) {
        target_app = direct;
      }
    }
    if (!target_app && build_s[0]) {
      dn = _snwprintf(direct, MAX_PATH * 4, L"%ls\\releases\\%ls\\%ls", self, build_s, exe_name);
      if (dn > 0 && dn < MAX_PATH * 4 && GetFileAttributesW(direct) != INVALID_FILE_ATTRIBUTES) {
        target_app = direct;
      }
    }
    if (!target_app) return 1;
    cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, target_app);
    for (int i = 1; i < argc; i++) cmd_ok = cmd_ok && append_quoted(&cmd, &clen, &ccap, argv[i]);
  }
  if (!cmd_ok || !cmd) {
    free(cmd);
    return 1;
  }

  STARTUPINFOW si;
  memset(&si, 0, sizeof si);
  si.cb = sizeof si;
  PROCESS_INFORMATION pi;
  memset(&pi, 0, sizeof pi);
  DWORD flags = CREATE_NO_WINDOW;
  BOOL ok = CreateProcessW(target_app, cmd, NULL, NULL, redirected, flags, NULL, work_dir, &si, &pi);
  free(cmd);
  if (!ok) return 1;

  DWORD code = 0;
  if (redirected) {
    WaitForSingleObject(pi.hProcess, INFINITE);
    GetExitCodeProcess(pi.hProcess, &code);
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return (int)code;
}
