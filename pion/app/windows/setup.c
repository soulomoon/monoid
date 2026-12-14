// still.fail's installer for Windows (scripts/win.sh setup, scripts/beta.sh win): one program that puts the app in its
// place for this Windows user, no administrator asked, as still.fail's desktop app's installer did (electron-builder's
// one-click NSIS, per user: apps/desktop/package.json). It is also what that app's updater runs (electron-updater's
// NsisUpdater: `--updated /S --force-run`), so an installed desktop app's 更新 puts this app in its place, and what this
// app's own updater runs (the host's update_install). What it carries: the app's files and their words (setup.env:
// APP_NAME, APP_ID, EXE, DIR, VERSION), packed after the program (`--pack`, LZMS by Windows' own Compression API).
// Its raw form (`--raw`) is the same program carrying the same files stored as they are (MAGIC_RAW): what an app's
// delta update makes from the installed files (the host's win_update.h, update_delta.h), as small a change from them
// as can be, and installs as this one does.
//
//   setup.exe [/S] [--updated] [--force-run] [/D=<dir>]   installs (/S: no window; --force-run: the app opened after,
//                                                          as it is anyway without /S)
//   setup.exe --uninstall [/S]                             what it put there taken away (the person's data left): from
//                                                          a copy of itself in the temporary folder, `--uninstall-from
//                                                          <dir> [--after <pid>]`, once this one has ended
//   setup.exe --pack [--stub PROGRAM] OUT ENV FILE…        (the build's) this program (or PROGRAM, this one built for
//                                                          another machine: ARM64's, packed on x64) with ENV and FILEs
//                                                          packed after it
//   setup.exe --raw OUT                                    (the release's) this installer again, what it carries stored:
//                                                          the same program, the same files in the same order, nothing
//                                                          else (no time, no path): the same bytes each time
//
// Installing: into %LOCALAPPDATA%\Programs\<DIR> (where the desktop app's installer put it, the one its uninstall
// entry names if it says another), the app there first ended (its windows asked to close, then ended: the desktop app's
// updater has stopped its own station and quit by then), its files made in a folder beside, the old one put aside and
// this one put in its place (else, the old one's files in use, written over); the old one's files (Electron's) gone; the
// uninstall entry the desktop app's installer made taken over (found by where it points), else one made; the start
// menu's shortcut made where there is none (the app's AppUserModelID on it, as the desktop app's installer set it); the
// desktop's too on a first install; then the app opened, as from the start menu (the person's own environment). What it
// says goes on stdout and in %TEMP%\<DIR>-setup.log.
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <commctrl.h>
#include <compressapi.h>
#include <objbase.h>
#include <propsys.h>
#include <restartmanager.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <tlhelp32.h>
#include <userenv.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include "../native/station_uninstall.h"  // this machine's station taken away with the app (station_with_app)
#include "../native/station_with_app.h"   // cross-brand coexistence & path boundary helpers for uninstall

#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "cabinet.lib")
#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "propsys.lib")
#pragma comment(lib, "rstrtmgr.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "uuid.lib")
#pragma comment(lib, "version.lib")
#pragma comment(linker, "/SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup")
#pragma comment(linker, "\"/manifestdependency:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\"")

static const char MAGIC[8] = {'M', 'B', 'S', 'E', 'T', 'U', 'P', '1'};      // what it carries packed (LZMS)
static const char MAGIC_RAW[8] = {'M', 'B', 'S', 'E', 'T', 'U', 'P', '0'};  // stored, as they are (--raw)

// whether 8 bytes are a payload's mark: 1 packed, 2 stored, 0 neither
static int payload_mark(const unsigned char *b) {
  return !memcmp(b, MAGIC, 8) ? 1 : !memcmp(b, MAGIC_RAW, 8) ? 2 : 0;
}
// System.AppUserModel.ID
static const PROPERTYKEY app_id_key = {{0x9F4C2855, 0x9F79, 0x4B39, {0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3}}, 5};

// ---- what it says ----

static FILE *log_file;
static void say(const wchar_t *fmt, ...) {
  wchar_t b[2048];
  va_list a;
  va_start(a, fmt);
  _vsnwprintf(b, 2048, fmt, a);
  va_end(a);
  b[2047] = 0;
  char u[6144];
  WideCharToMultiByte(CP_UTF8, 0, b, -1, u, sizeof u, NULL, NULL);
  fprintf(stdout, "setup: %s\n", u);
  fflush(stdout);
  if (log_file) fprintf(log_file, "%s\n", u), fflush(log_file);
}

// ---- the files it carries ----

typedef struct {
  wchar_t name[MAX_PATH];
  unsigned char *data;
  size_t size;
} entry;

static entry *entries;
static int nentries;
static wchar_t env_text[4096];  // setup.env's lines

// NAME's value in setup.env, "" none
static void env_get(const wchar_t *name, wchar_t *out, size_t cap) {
  out[0] = 0;
  size_t k = wcslen(name);
  for (const wchar_t *l = env_text; *l;) {
    const wchar_t *end = wcschr(l, L'\n');
    size_t n = end ? (size_t)(end - l) : wcslen(l);
    if (n > k && !wcsncmp(l, name, k) && l[k] == L'=') {
      size_t v = n - k - 1;
      if (v >= cap) v = cap - 1;
      wcsncpy_s(out, cap, l + k + 1, v);
      while (v > 0 && (out[v - 1] == L'\r' || out[v - 1] == L' ')) out[--v] = 0;
      return;
    }
    l += n + (end ? 1 : 0);
  }
}

static unsigned char *read_all(const wchar_t *path, size_t *n) {
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) return NULL;
  LARGE_INTEGER size;
  GetFileSizeEx(f, &size);
  unsigned char *b = (unsigned char *)malloc((size_t)size.QuadPart + 1);
  size_t got = 0;
  while (b && got < (size_t)size.QuadPart) {
    DWORD k = 0;
    if (!ReadFile(f, b + got, (DWORD)((size_t)size.QuadPart - got > (1u << 30) ? (1u << 30) : (size_t)size.QuadPart - got), &k, NULL) || !k)
      break;
    got += k;
  }
  CloseHandle(f);
  if (!b || got != (size_t)size.QuadPart) {
    free(b);
    return NULL;
  }
  *n = got;
  return b;
}

static int write_all(const wchar_t *path, const void *b, size_t n) {
  HANDLE f = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (f == INVALID_HANDLE_VALUE) return 0;
  size_t put = 0;
  while (put < n) {
    DWORD k = 0;
    if (!WriteFile(f, (const char *)b + put, (DWORD)(n - put > (1u << 30) ? (1u << 30) : n - put), &k, NULL) || !k) break;
    put += k;
  }
  CloseHandle(f);
  return put == n;
}

// Locate the logical end of the appended payload inside `b[0..n)`. For unsigned installers the trailer sits
// directly at physical EOF `n`; for Authenticode-signed installers, `signtool` appends the PE Attribute
// Certificate Table (DataDirectory[4], `IMAGE_DIRECTORY_ENTRY_SECURITY`, padded to 8-byte alignment) after the
// payload, so fall back to scanning up to 7 alignment bytes before the Security Directory's file offset.
// When `sec_dir_off` is non-NULL and a PE Security Directory was stripped, stores the byte offset of that
// 8-byte DataDirectory entry so callers writing an unsigned copy (`--raw`, uninstaller) can zero it cleanly.
static size_t payload_end_offset(const unsigned char *b, size_t n, size_t *sec_dir_off) {
  if (sec_dir_off) *sec_dir_off = 0;
  if (!b || n < 16) return 0;
  if (payload_mark(b + n - 8)) return n;
  if (n < 0x40 || b[0] != 'M' || b[1] != 'Z') return 0;
  uint32_t pe = 0;
  memcpy(&pe, b + 0x3C, 4);
  if ((size_t)pe + 26 > n || memcmp(b + pe, "PE\0\0", 4) != 0) return 0;
  size_t opt = (size_t)pe + 24;
  uint16_t magic = 0;
  memcpy(&magic, b + opt, 2);
  size_t num_rva_off = (magic == 0x20b) ? (opt + 108) : (magic == 0x10b) ? (opt + 92) : 0;
  size_t dd_off = (magic == 0x20b) ? (opt + 144) : (magic == 0x10b) ? (opt + 128) : 0;
  if (!dd_off || dd_off + 8 > n) return 0;
  uint32_t num_rva = 0, sec_off = 0, sec_size = 0;
  memcpy(&num_rva, b + num_rva_off, 4);
  if (num_rva <= 4) return 0;
  memcpy(&sec_off, b + dd_off, 4);
  memcpy(&sec_size, b + dd_off + 4, 4);
  if (sec_off < 16 || sec_size == 0 || (size_t)sec_off > n) return 0;
  for (size_t pad = 0; pad < 8 && (size_t)sec_off >= 16 + pad; pad++) {
    size_t end = (size_t)sec_off - pad;
    if (payload_mark(b + end - 8)) {
      if (sec_dir_off) *sec_dir_off = dd_off;
      return end;
    }
  }
  return 0;
}

// The payload after this program: MAGIC, its count, then each: its name's length (u16) and name (UTF-16), its size and
// its packed size (u64 each), its packed bytes; at the payload end the payload's offset (u64) and MAGIC. A raw
// installer's is the same with MAGIC_RAW at both ends, each file's packed size its size and its bytes as they are.
// *stub: where the program itself ends (what an uninstaller copies). 1 when read.
static int payload_read(size_t *stub) {
  wchar_t self[MAX_PATH * 2];
  GetModuleFileNameW(NULL, self, MAX_PATH * 2);
  size_t n = 0;
  unsigned char *b = read_all(self, &n);
  size_t pend = payload_end_offset(b, n, NULL);
  int kind = pend >= 16 ? payload_mark(b + pend - 8) : 0;
  if (!kind) {
    free(b);
    return 0;
  }
  uint64_t at;
  memcpy(&at, b + pend - 16, 8);
  *stub = (size_t)at;
  if (at > pend - 16 || pend - 16 - at < 12 || payload_mark(b + at) != kind) {
    free(b);
    return 0;
  }
  size_t p = (size_t)at + 8, end = pend - 16;
  uint32_t count;
  memcpy(&count, b + p, 4);
  p += 4;
  DECOMPRESSOR_HANDLE d = NULL;
  if (kind == 1 && !CreateDecompressor(COMPRESS_ALGORITHM_LZMS, NULL, &d)) {
    free(b);
    return 0;
  }
  entries = (entry *)calloc(count ? count : 1, sizeof(entry));
  int ok = entries != NULL;
  for (uint32_t i = 0; ok && i < count; i++) {
    uint16_t nl;
    uint64_t size, packed;
    if (end - p < 2) {
      ok = 0;
      break;
    }
    memcpy(&nl, b + p, 2);
    p += 2;
    if (nl >= MAX_PATH || end - p < (size_t)nl * 2 + 16) {
      ok = 0;
      break;
    }
    memcpy(entries[i].name, b + p, (size_t)nl * 2);
    entries[i].name[nl] = 0;
    p += (size_t)nl * 2;
    memcpy(&size, b + p, 8);
    memcpy(&packed, b + p + 8, 8);
    p += 16;
    if (packed > end - p || (kind == 2 && packed != size)) {
      ok = 0;
      break;
    }
    entries[i].data = (unsigned char *)malloc(size ? (size_t)size : 1);
    SIZE_T got = 0;
    if (kind == 2) {
      if (entries[i].data && size) memcpy(entries[i].data, b + p, (size_t)size);
      ok = entries[i].data != NULL;
    } else {
      ok = entries[i].data && (size == 0 || (Decompress(d, b + p, (SIZE_T)packed, entries[i].data, (SIZE_T)size, &got) && got == size));
    }
    entries[i].size = (size_t)size;
    p += (size_t)packed;
    nentries++;
  }
  if (d) CloseDecompressor(d);
  free(b);
  for (int i = 0; i < nentries; i++)
    if (!wcscmp(entries[i].name, L"setup.env")) {
      int w = MultiByteToWideChar(CP_UTF8, 0, (const char *)entries[i].data, (int)entries[i].size, env_text, 4095);
      env_text[w > 0 ? w : 0] = 0;
    }
  return ok;
}

// A payload written whole after a program (STUB, its SN bytes) into TO, as payload_read reads it: MAGIC_ at both ends,
// COUNT files, each its name, its size (SIZES), its stored size (STORED) and its stored bytes (BYTES: packed, or as
// they are). One writer for the packed installer, its raw form made by --pack (MBUI_SETUP_RAW) and by --raw, so the
// two raw forms are the same bytes. Each piece in as many WriteFile calls as it takes, every one checked: 1 written,
// else TO taken away.
static int put_all(HANDLE out, const void *p, size_t n) {
  const unsigned char *at = (const unsigned char *)p;
  while (n > 0) {
    DWORD k = 0;
    if (!WriteFile(out, at, (DWORD)(n > (1u << 30) ? (1u << 30) : n), &k, NULL) || !k) return 0;
    at += k, n -= k;
  }
  return 1;
}
static int write_payload(const wchar_t *to, const unsigned char *stub, size_t sn, const char *magic_, uint32_t count,
                         const wchar_t *const *names, const size_t *sizes, const size_t *stored,
                         const unsigned char *const *bytes) {
  HANDLE out = CreateFileW(to, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (out == INVALID_HANDLE_VALUE) return 0;
  uint64_t at = sn;
  int ok = put_all(out, stub, sn) && put_all(out, magic_, 8) && put_all(out, &count, 4);
  for (uint32_t i = 0; ok && i < count; i++) {
    uint16_t nl = (uint16_t)wcslen(names[i]);
    uint64_t size = sizes[i], pk = stored[i];
    ok = put_all(out, &nl, 2) && put_all(out, names[i], (size_t)nl * 2) && put_all(out, &size, 8) && put_all(out, &pk, 8) &&
         put_all(out, bytes[i], stored[i]);
  }
  ok = ok && put_all(out, &at, 8) && put_all(out, magic_, 8);
  CloseHandle(out);
  if (!ok) DeleteFileW(to);
  return ok;
}

// --pack's files, each packed on its own (LZMS's blocks hold nothing of another file's): the biggest first, by as
// many threads as the machine has cores (8 at most), each with its own compressor. One after another they were 23 s of
// a release's job on its 4 cores, the program's 45 MB most of it (2026-11-17).
typedef struct {
  const wchar_t *name;
  unsigned char *b, *z;
  size_t n;
  SIZE_T packed;
  DWORD err;
} pack_item;
typedef struct {
  pack_item *items;
  int *order;
  LONG next;
  int count;
} pack_work;
static DWORD WINAPI pack_thread(void *arg) {
  pack_work *w = (pack_work *)arg;
  COMPRESSOR_HANDLE c = NULL;
  DWORD no_c = CreateCompressor(COMPRESS_ALGORITHM_LZMS, NULL, &c) ? 0 : GetLastError();
  if (no_c) c = NULL;
  for (;;) {
    LONG i = InterlockedIncrement(&w->next) - 1;
    if (i >= w->count) break;
    pack_item *it = &w->items[w->order[i]];
    SIZE_T cap = it->n + it->n / 2 + 65536;
    it->z = (unsigned char *)malloc(cap);
    if (!c) it->err = no_c ? no_c : ERROR_INVALID_HANDLE;
    else if (!it->z) it->err = ERROR_NOT_ENOUGH_MEMORY;
    else if (it->n && !Compress(c, it->b, it->n, it->z, cap, &it->packed)) it->err = GetLastError() ? GetLastError() : ERROR_GEN_FAILURE;
  }
  if (c) CloseCompressor(c);
  return 0;
}

// --pack [--stub PROGRAM] OUT ENV FILE…: this program with ENV (as setup.env) and the FILEs (by their own names) after
// it, in that order; with MBUI_SETUP_RAW (a path) its raw form written there too, as --raw would write it, from the
// files as read (the release's: --raw after it unpacked them all again, 2026-11-17). --stub: PROGRAM in this one's
// place, the same source built for another machine (scripts/win.sh setup for Windows on ARM64, cross-built on x64,
// where that program cannot run): what it carries is the same whichever machine packs it.
static int pack(int argc, wchar_t **argv) {
  const wchar_t *stub_path = NULL;
  if (argc >= 3 && !wcscmp(argv[2], L"--stub")) {
    if (argc < 4) return 2;
    stub_path = argv[3];
    argv += 2, argc -= 2;
  }
  if (argc < 4) return 2;
  wchar_t self[MAX_PATH * 2];
  if (stub_path) wcsncpy_s(self, MAX_PATH * 2, stub_path, _TRUNCATE);
  else GetModuleFileNameW(NULL, self, MAX_PATH * 2);
  size_t sn = 0;
  unsigned char *me = read_all(self, &sn);
  if (!me) {
    if (stub_path) say(L"no %ls", stub_path);
    return 1;
  }
  // (this program as built, not one with a payload already, packed or stored, signed or unsigned)
  size_t sec_dd = 0;
  size_t pend = payload_end_offset(me, sn, &sec_dd);
  if (pend >= 16) {
    memcpy(&sn, me + pend - 16, 8);
    if (sec_dd && sec_dd + 8 <= sn) memset(me + sec_dd, 0, 8);
  }
  int count = argc - 3, rc = 1;
  pack_item *items = (pack_item *)calloc((size_t)count, sizeof(pack_item));
  int *order = (int *)calloc((size_t)count, sizeof(int));
  const wchar_t **names = (const wchar_t **)calloc((size_t)count, sizeof(wchar_t *));
  size_t *sizes = (size_t *)calloc((size_t)count, sizeof(size_t)), *stored = (size_t *)calloc((size_t)count, sizeof(size_t));
  const unsigned char **bytes = (const unsigned char **)calloc((size_t)count, sizeof(unsigned char *));
  HANDLE threads[8];
  int nthreads = 0;
  if (!items || !order || !names || !sizes || !stored || !bytes) goto done;
  for (int i = 0; i < count; i++) {
    const wchar_t *path = argv[i + 3];
    items[i].b = read_all(path, &items[i].n);
    if (!items[i].b) {
      say(L"no %ls", path);
      goto done;
    }
    const wchar_t *name = i == 0 ? L"setup.env" : wcsrchr(path, L'\\') ? wcsrchr(path, L'\\') + 1 : path;
    if (wcsrchr(name, L'/')) name = wcsrchr(name, L'/') + 1;
    items[i].name = name;
    // (the biggest first: an insertion by size, a handful of files)
    int j = i;
    while (j > 0 && items[order[j - 1]].n < items[i].n) order[j] = order[j - 1], j--;
    order[j] = i;
  }
  SYSTEM_INFO si;
  GetSystemInfo(&si);
  int want = (int)si.dwNumberOfProcessors;
  if (want > 8) want = 8;
  if (want > count) want = count;
  if (want < 1) want = 1;
  pack_work work = {items, order, 0, count};
  for (; nthreads < want; nthreads++) {
    threads[nthreads] = CreateThread(NULL, 0, pack_thread, &work, 0, NULL);
    if (!threads[nthreads]) break;
  }
  if (nthreads == 0) pack_thread(&work);  // (no thread to be had: packed here)
  else WaitForMultipleObjects((DWORD)nthreads, threads, TRUE, INFINITE);
  for (int t = 0; t < nthreads; t++) CloseHandle(threads[t]);
  for (int i = 0; i < count; i++)
    if (items[i].err) {
      say(L"%ls not packed (%lu)", items[i].name, items[i].err);
      goto done;
    }
  for (int i = 0; i < count; i++) {
    names[i] = items[i].name, sizes[i] = items[i].n, stored[i] = items[i].packed, bytes[i] = items[i].z;
    say(L"packed %ls: %zu bytes as %zu", items[i].name, items[i].n, (size_t)items[i].packed);
  }
  if (!write_payload(argv[2], me, sn, MAGIC, (uint32_t)count, names, sizes, stored, bytes)) {
    say(L"%ls not written (%lu)", argv[2], GetLastError());
    goto done;
  }
  wchar_t raw_to[MAX_PATH * 2];
  DWORD rl = GetEnvironmentVariableW(L"MBUI_SETUP_RAW", raw_to, MAX_PATH * 2);
  if (rl > 0 && rl < MAX_PATH * 2) {
    for (int i = 0; i < count; i++) stored[i] = items[i].n, bytes[i] = items[i].b;
    if (!write_payload(raw_to, me, sn, MAGIC_RAW, (uint32_t)count, names, sizes, stored, bytes)) {
      say(L"%ls not written (%lu)", raw_to, GetLastError());
      goto done;
    }
    say(L"%ls: %d files stored", raw_to, count);
  } else if (rl >= MAX_PATH * 2) {
    say(L"MBUI_SETUP_RAW is too long");
    goto done;
  }
  rc = 0;
done:
  if (items)
    for (int i = 0; i < count; i++) free(items[i].b), free(items[i].z);
  free(items), free(order), free((void *)names), free(sizes), free(stored), free((void *)bytes), free(me);
  return rc;
}

// --raw OUT: this installer written again with what it carries stored (MAGIC_RAW): the same program, the same files in
// the same order, each its size as its packed size and its bytes as they are; nothing of the time or of where it is
static int raw(const wchar_t *to) {
  size_t stub = 0, sn = 0;
  if (!payload_read(&stub)) {
    say(L"this installer is damaged");
    return 1;
  }
  wchar_t self[MAX_PATH * 2];
  GetModuleFileNameW(NULL, self, MAX_PATH * 2);
  unsigned char *me = read_all(self, &sn);
  if (!me || stub > sn) {
    free(me);
    return 1;
  }
  size_t sec_dd = 0;
  if (payload_end_offset(me, sn, &sec_dd) && sec_dd && sec_dd + 8 <= stub) memset(me + sec_dd, 0, 8);
  int n = nentries ? nentries : 1;
  const wchar_t **names = (const wchar_t **)calloc((size_t)n, sizeof(wchar_t *));
  size_t *sizes = (size_t *)calloc((size_t)n, sizeof(size_t));
  const unsigned char **bytes = (const unsigned char **)calloc((size_t)n, sizeof(unsigned char *));
  int ok = names && sizes && bytes;
  for (int i = 0; ok && i < nentries; i++) names[i] = entries[i].name, sizes[i] = entries[i].size, bytes[i] = entries[i].data;
  ok = ok && write_payload(to, me, stub, MAGIC_RAW, (uint32_t)nentries, names, sizes, sizes, bytes);
  free(me), free((void *)names), free(sizes), free((void *)bytes);
  if (!ok) {
    say(L"%ls not written (%lu)", to, GetLastError());
    return 1;
  }
  say(L"%ls: %d files stored", to, nentries);
  return 0;
}

// ---- the app's place ----

static wchar_t app_name[128], app_id[128], exe_name[128], dir_name[128], version[64];
static wchar_t install_dir[MAX_PATH];

// UTF-16 to UTF-8 helper into a fixed buffer (empty string on failure).
static void wide_to_utf8(const wchar_t *w, char *out, size_t cap) {
  if (!out || cap == 0) return;
  out[0] = 0;
  if (!w || !*w) return;
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, out, (int)cap, NULL, NULL);
  if (n <= 0) out[0] = 0;
}

// what the uninstall entry of an install at `dir` is called (the desktop app's installer's GUID, or this one's id):
// found by where its entries point, "" none
static void uninstall_key_of(const wchar_t *dir, wchar_t *out, size_t cap) {
  out[0] = 0;
  char dir8[MAX_PATH * 4];
  wide_to_utf8(dir, dir8, sizeof dir8);
  HKEY root;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", 0, KEY_READ, &root) != ERROR_SUCCESS)
    return;
  wchar_t name[256];
  for (DWORD i = 0;; i++) {
    DWORD n = 256;
    if (RegEnumKeyExW(root, i, name, &n, NULL, NULL, NULL, NULL) != ERROR_SUCCESS) break;
    wchar_t where[MAX_PATH * 2] = L"", uninstall[MAX_PATH * 2] = L"";
    DWORD wn = sizeof where, un = sizeof uninstall;
    RegGetValueW(root, name, L"InstallLocation", RRF_RT_REG_SZ, NULL, where, &wn);
    RegGetValueW(root, name, L"UninstallString", RRF_RT_REG_SZ, NULL, uninstall, &un);
    char where8[MAX_PATH * 4], uninst8[MAX_PATH * 4];
    wide_to_utf8(where, where8, sizeof where8);
    wide_to_utf8(uninstall, uninst8, sizeof uninst8);
    if ((where8[0] && station_dirs_equal(dir8, where8)) || (uninst8[0] && station_uninstall_cmd_in_dir(dir8, uninst8))) {
      lstrcpynW(out, name, (int)cap);
      break;
    }
  }
  RegCloseKey(root);
}

// the processes whose program is in `dir`: asked to close (their windows), waited for, then ended
static void end_running(const wchar_t *dir) {
  size_t dn = wcslen(dir);
  for (int round = 0; round < 2; round++) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return;
    PROCESSENTRY32W pe = {sizeof pe};
    HANDLE waiting[64];
    int nw = 0;
    for (BOOL more = Process32FirstW(snap, &pe); more; more = Process32NextW(snap, &pe)) {
      if (pe.th32ProcessID == GetCurrentProcessId()) continue;
      HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE, FALSE, pe.th32ProcessID);
      if (!h) continue;
      wchar_t path[MAX_PATH * 2];
      DWORD n = MAX_PATH * 2;
      if (QueryFullProcessImageNameW(h, 0, path, &n) && !_wcsnicmp(path, dir, dn) && path[dn] == L'\\' && nw < 64) {
        if (round == 0) {
          say(L"%ls runs: asked to end", path);
          waiting[nw++] = h;
          continue;
        }
        say(L"%ls still runs: ended", path);
        TerminateProcess(h, 1);
        WaitForSingleObject(h, 5000);
      }
      CloseHandle(h);
    }
    CloseHandle(snap);
    if (round == 0) {
      // (its windows told to close: the app put away to its tray takes that as put away, so it is ended after)
      for (int i = 0; i < nw; i++) {
        if (WaitForSingleObject(waiting[i], 15000) != WAIT_OBJECT_0) TerminateProcess(waiting[i], 1), WaitForSingleObject(waiting[i], 5000);
        CloseHandle(waiting[i]);
      }
      if (nw == 0) return;
    }
  }
}

// The first file under `dir` another process has open so that it may not be taken away (into `held`): 0 when none is.
static int held_file(const wchar_t *dir, wchar_t *held, size_t cap) {
  wchar_t glob[MAX_PATH * 2];
  _snwprintf(glob, MAX_PATH * 2, L"%ls\\*", dir);
  WIN32_FIND_DATAW e;
  HANDLE h = FindFirstFileW(glob, &e);
  if (h == INVALID_HANDLE_VALUE) return 0;
  int found = 0;
  do {
    if (!wcscmp(e.cFileName, L".") || !wcscmp(e.cFileName, L"..")) continue;
    wchar_t p[MAX_PATH * 2];
    _snwprintf(p, MAX_PATH * 2, L"%ls\\%ls", dir, e.cFileName);
    if (e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
      if (!(e.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) found = held_file(p, held, cap);
      continue;
    }
    // (opened to be taken away, sharing nothing: what another holds without letting it go refuses it)
    HANDLE f = CreateFileW(p, DELETE, 0, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (f != INVALID_HANDLE_VALUE) {
      CloseHandle(f);
    } else if (GetLastError() == ERROR_SHARING_VIOLATION || GetLastError() == ERROR_ACCESS_DENIED) {
      lstrcpynW(held, p, (int)cap);
      found = 1;
    }
  } while (!found && FindNextFileW(h, &e));
  FindClose(h);
  return found;
}

// The processes that hold `path` open, as the system's Restart Manager has them: their handles (opened to be waited
// for and ended), at most `cap`; how many.
static int holders(const wchar_t *path, HANDLE *out, int cap) {
  DWORD session = 0;
  WCHAR key[CCH_RM_SESSION_KEY + 1] = {0};
  if (RmStartSession(&session, 0, key) != ERROR_SUCCESS) return 0;
  int n = 0;
  LPCWSTR files[1] = {path};
  UINT need = 0, have = 16;
  RM_PROCESS_INFO info[16];
  DWORD why = 0;
  if (RmRegisterResources(session, 1, files, 0, NULL, 0, NULL) == ERROR_SUCCESS &&
      (RmGetList(session, &need, &have, info, &why) == ERROR_SUCCESS || have > 0)) {
    for (UINT i = 0; i < have && n < cap; i++) {
      HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE, FALSE,
                             info[i].Process.dwProcessId);
      if (!h) h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, info[i].Process.dwProcessId);
      if (h) out[n++] = h;
    }
  }
  RmEndSession(session);
  return n;
}

// What is put aside let go of first: what runs from it ended (end_running); then, while a file of it is still held (a
// process of its own not yet gone as its windows closed, one that ended with its files not yet let go, a scanner
// reading what was just written), those holding it (the Restart Manager's) ended where their program is in it, waited
// for else, as each lets go, 30 s at most, after which what is held is written over where it can be.
static void let_go(const wchar_t *dir) {
  end_running(dir);
  size_t dn = wcslen(dir);
  wchar_t held[MAX_PATH * 2], last[MAX_PATH * 2] = L"";
  for (ULONGLONG t0 = GetTickCount64(); held_file(dir, held, MAX_PATH * 2);) {
    ULONGLONG spent = GetTickCount64() - t0;
    if (spent >= 30000) {
      say(L"%ls still held after %llu ms", held, spent);
      return;
    }
    HANDLE hs[16];
    int n = holders(held, hs, 16);
    if (wcscmp(held, last) != 0) say(L"%ls held by %d (%llu ms)", held, n, spent);
    lstrcpynW(last, held, MAX_PATH * 2);
    for (int i = 0; i < n; i++) {
      wchar_t path[MAX_PATH * 2];
      DWORD pn = MAX_PATH * 2;
      if (QueryFullProcessImageNameW(hs[i], 0, path, &pn) && !_wcsnicmp(path, dir, dn) && path[dn] == L'\\') {
        say(L"%ls holds it: ended", path);
        TerminateProcess(hs[i], 1);
      }
    }
    // (waited for: one of them gone, or a while for one that lets go of the file and goes on)
    if (n > 0) WaitForMultipleObjects((DWORD)n, hs, FALSE, 500);
    else Sleep(100);
    for (int i = 0; i < n; i++) CloseHandle(hs[i]);
  }
}

// `dir` and everything in it gone, as far as it can be: 1 when it is. Never recurses into a top-level or nested
// directory junction / reparse point (only removes the reparse point itself).
static int remove_tree(const wchar_t *dir) {
  DWORD attr = GetFileAttributesW(dir);
  if (attr == INVALID_FILE_ATTRIBUTES) return 1;
  if (attr & FILE_ATTRIBUTE_REPARSE_POINT) {
    if (attr & FILE_ATTRIBUTE_DIRECTORY) return RemoveDirectoryW(dir) || GetFileAttributesW(dir) == INVALID_FILE_ATTRIBUTES;
    return DeleteFileW(dir) || GetFileAttributesW(dir) == INVALID_FILE_ATTRIBUTES;
  }
  wchar_t glob[MAX_PATH * 2];
  _snwprintf(glob, MAX_PATH * 2, L"%ls\\*", dir);
  WIN32_FIND_DATAW e;
  HANDLE h = FindFirstFileW(glob, &e);
  if (h != INVALID_HANDLE_VALUE) {
    do {
      if (!wcscmp(e.cFileName, L".") || !wcscmp(e.cFileName, L"..")) continue;
      wchar_t p[MAX_PATH * 2];
      _snwprintf(p, MAX_PATH * 2, L"%ls\\%ls", dir, e.cFileName);
      if (e.dwFileAttributes & FILE_ATTRIBUTE_READONLY) SetFileAttributesW(p, e.dwFileAttributes & ~FILE_ATTRIBUTE_READONLY);
      if ((e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(e.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) remove_tree(p);
      else if (e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) RemoveDirectoryW(p);
      else DeleteFileW(p);
    } while (FindNextFileW(h, &e));
    FindClose(h);
  }
  return RemoveDirectoryW(dir) || GetFileAttributesW(dir) == INVALID_FILE_ATTRIBUTES;
}

// a shortcut at `lnk` to the app's program, carrying the app's id (what its taskbar button and notifications go by)
static int shortcut(const wchar_t *lnk, const wchar_t *target) {
  IShellLinkW *sl = NULL;
  if (FAILED(CoCreateInstance(&CLSID_ShellLink, NULL, CLSCTX_INPROC_SERVER, &IID_IShellLinkW, (void **)&sl))) return 0;
  IShellLinkW_SetPath(sl, target);
  IShellLinkW_SetWorkingDirectory(sl, install_dir);
  IShellLinkW_SetIconLocation(sl, target, 0);
  IPropertyStore *ps = NULL;
  if (SUCCEEDED(IShellLinkW_QueryInterface(sl, &IID_IPropertyStore, (void **)&ps))) {
    PROPVARIANT v;
    PropVariantInit(&v);
    size_t n = (wcslen(app_id) + 1) * sizeof(wchar_t);
    v.vt = VT_LPWSTR;
    v.pwszVal = (LPWSTR)CoTaskMemAlloc(n);
    if (v.pwszVal) {
      memcpy(v.pwszVal, app_id, n);
      IPropertyStore_SetValue(ps, &app_id_key, &v);
      IPropertyStore_Commit(ps);
    }
    PropVariantClear(&v);
    IPropertyStore_Release(ps);
  }
  IPersistFile *pf = NULL;
  int ok = SUCCEEDED(IShellLinkW_QueryInterface(sl, &IID_IPersistFile, (void **)&pf)) && SUCCEEDED(IPersistFile_Save(pf, lnk, TRUE));
  if (pf) IPersistFile_Release(pf);
  IShellLinkW_Release(sl);
  return ok;
}

// An older preview install made shortcuts under its former name. Rename only shortcuts to this installation, and
// leave an existing shortcut at the new name or an unrelated shortcut at the old name alone.
static void rename_preview_shortcut(const wchar_t *folder, const wchar_t *exe) {
  if (wcscmp(app_id, L"fail.still.mbui") || wcscmp(app_name, L"still.fail preview") || !folder[0]) return;
  wchar_t old[MAX_PATH * 2], next[MAX_PATH * 2], target[MAX_PATH * 2] = {0};
  _snwprintf(old, MAX_PATH * 2, L"%ls\\still.fail mbui.lnk", folder);
  _snwprintf(next, MAX_PATH * 2, L"%ls\\%ls.lnk", folder, app_name);
  if (GetFileAttributesW(old) == INVALID_FILE_ATTRIBUTES || GetFileAttributesW(next) != INVALID_FILE_ATTRIBUTES) return;
  IShellLinkW *sl = NULL;
  if (FAILED(CoCreateInstance(&CLSID_ShellLink, NULL, CLSCTX_INPROC_SERVER, &IID_IShellLinkW, (void **)&sl))) return;
  IPersistFile *pf = NULL;
  int ours = 0;
  if (SUCCEEDED(IShellLinkW_QueryInterface(sl, &IID_IPersistFile, (void **)&pf))) {
    ours = SUCCEEDED(IPersistFile_Load(pf, old, STGM_READ)) &&
        SUCCEEDED(IShellLinkW_GetPath(sl, target, MAX_PATH * 2, NULL, SLGP_RAWPATH)) &&
        !_wcsicmp(target, exe);
    IPersistFile_Release(pf);
  }
  IShellLinkW_Release(sl);
  if (ours) MoveFileW(old, next);
}

static void known(REFKNOWNFOLDERID id, wchar_t *out) {
  PWSTR p = NULL;
  out[0] = 0;
  if (SUCCEEDED(SHGetKnownFolderPath(id, 0, NULL, &p))) lstrcpynW(out, p, MAX_PATH);
  CoTaskMemFree(p);
}

static void reg_str(HKEY k, const wchar_t *name, const wchar_t *v) {
  RegSetValueExW(k, name, 0, REG_SZ, (const BYTE *)v, (DWORD)((wcslen(v) + 1) * sizeof(wchar_t)));
}

// ---- a window while it works (not with /S) ----

static HWND shown;
static DWORD WINAPI window_thread(void *arg) {
  (void)arg;
  INITCOMMONCONTROLSEX icc = {sizeof icc, ICC_PROGRESS_CLASS};
  InitCommonControlsEx(&icc);
  int zh = PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_CHINESE;
  wchar_t words[256];
  _snwprintf(words, 256, zh ? L"正在安装 %ls…" : L"Installing %ls…", app_name);
  int dpi = (int)GetDpiForSystem();
  int w = MulDiv(360, dpi, 96), h = MulDiv(120, dpi, 96);
  shown = CreateWindowExW(WS_EX_TOPMOST, L"STATIC", app_name, WS_POPUPWINDOW | WS_CAPTION | WS_VISIBLE,
                          (GetSystemMetrics(SM_CXSCREEN) - w) / 2, (GetSystemMetrics(SM_CYSCREEN) - h) / 2, w, h, NULL, NULL,
                          GetModuleHandleW(NULL), NULL);
  RECT rc;
  GetClientRect(shown, &rc);
  int pad = MulDiv(16, dpi, 96);
  CreateWindowExW(0, L"STATIC", words, WS_CHILD | WS_VISIBLE, pad, pad, rc.right - 2 * pad, MulDiv(20, dpi, 96), shown, NULL,
                  NULL, NULL);
  HWND bar = CreateWindowExW(0, PROGRESS_CLASSW, NULL, WS_CHILD | WS_VISIBLE | PBS_MARQUEE, pad, pad + MulDiv(30, dpi, 96),
                             rc.right - 2 * pad, MulDiv(14, dpi, 96), shown, NULL, NULL, NULL);
  SendMessageW(bar, PBM_SETMARQUEE, TRUE, 30);
  MSG m;
  while (GetMessageW(&m, NULL, 0, 0) > 0) {
    TranslateMessage(&m);
    DispatchMessageW(&m);
  }
  return 0;
}

// ---- installing (immutable versioned slots + thin stub launcher) ----

// Parse trailing numeric build from VERSION (`0.1.<N>` -> `<N>`), 0 if malformed.
static uint64_t parse_build_number(const wchar_t *ver) {
  if (!ver || !*ver) return 0;
  const wchar_t *dot = wcsrchr(ver, L'.');
  const wchar_t *p = dot ? dot + 1 : ver;
  if (!*p) return 0;
  uint64_t out = 0;
  for (; *p; p++) {
    if (*p < L'0' || *p > L'9') return 0;
    out = out * 10 + (uint64_t)(*p - L'0');
  }
  return out;
}

// Whether an existing file on disk has byte-identical contents to `data[0..size)`.
static int file_matches_bytes(const wchar_t *path, const unsigned char *data, size_t size) {
  size_t n = 0;
  unsigned char *b = read_all(path, &n);
  int same = b && n == size && (size == 0 || memcmp(b, data, size) == 0);
  free(b);
  return same;
}

// Atomically write a root file into `dst` (via temp sibling + MoveFileExW). If `dst` is a currently-running
// executable held open by Windows, rename it aside to `<dst>.old-<pid>` first (Windows allows renaming running
// executables!), move the new file into place, and leave old copies for best-effort cleanup. If a scanner or
// process holds `dst` with `FileShare.None` (blocking rename/replace), wait boundedly via Restart Manager.
static int atomic_place_root_file(const wchar_t *dst, const unsigned char *data, size_t size) {
  if (file_matches_bytes(dst, data, size)) return 1;
  wchar_t tmp[MAX_PATH * 2], aside[MAX_PATH * 2];
  _snwprintf(tmp, MAX_PATH * 2, L"%ls.new-%lu", dst, GetCurrentProcessId());
  if (!write_all(tmp, data, size)) {
    DeleteFileW(tmp);
    return 0;
  }
  _snwprintf(aside, MAX_PATH * 2, L"%ls.old-%lu", dst, GetCurrentProcessId());
  int logged_held = 0;
  for (ULONGLONG t0 = GetTickCount64();;) {
    if (MoveFileExW(tmp, dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return 1;
    DWORD err = GetLastError();
    DeleteFileW(aside);
    if (MoveFileExW(dst, aside, MOVEFILE_REPLACE_EXISTING)) {
      if (MoveFileExW(tmp, dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(aside);  // best-effort; if held open, next install cleans `*.old-*`
        return 1;
      }
      MoveFileExW(aside, dst, MOVEFILE_REPLACE_EXISTING);
    }
    if (err != ERROR_SHARING_VIOLATION && err != ERROR_ACCESS_DENIED) break;
    ULONGLONG spent = GetTickCount64() - t0;
    if (spent >= 30000) {
      say(L"%ls still held after %llu ms", dst, spent);
      break;
    }
    HANDLE hs[16];
    int n = holders(dst, hs, 16);
    if (!logged_held) {
      say(L"%ls held by %d (%llu ms)", dst, n, spent);
      logged_held = 1;
    }
    if (n > 0) WaitForMultipleObjects((DWORD)n, hs, FALSE, 500);
    else Sleep(100);
    for (int i = 0; i < n; i++) CloseHandle(hs[i]);
  }
  DeleteFileW(tmp);
  return 0;
}

// Remove leftover `*.old-*`, `.legacy-*`, or stray legacy flat `*.dll` files from the root dir (best-effort;
// never touches `releases\` or `state\`).
static void cleanup_stale_root_artifacts(const wchar_t *dir) {
  wchar_t glob[MAX_PATH * 2], p[MAX_PATH * 2];
  _snwprintf(glob, MAX_PATH * 2, L"%ls\\*", dir);
  WIN32_FIND_DATAW e;
  HANDLE h = FindFirstFileW(glob, &e);
  if (h == INVALID_HANDLE_VALUE) return;
  do {
    if (!wcscmp(e.cFileName, L".") || !wcscmp(e.cFileName, L"..")) continue;
    size_t len = wcslen(e.cFileName);
    int is_legacy = !_wcsnicmp(e.cFileName, L".legacy-", 8);
    int is_old_exe = wcsstr(e.cFileName, L".old-") != NULL;
    int is_stray_dll = !(e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && len > 4 && !_wcsicmp(e.cFileName + len - 4, L".dll");
    if (!is_legacy && !is_old_exe && !is_stray_dll) continue;
    _snwprintf(p, MAX_PATH * 2, L"%ls\\%ls", dir, e.cFileName);
    if (e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
      if (e.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) RemoveDirectoryW(p);
      else remove_tree(p);
    } else {
      DeleteFileW(p);
    }
  } while (FindNextFileW(h, &e));
  FindClose(h);
}

// Whether `dir` holds a legacy flat installation (Electron `resources/` or flat `core.hbc`/`*.dll`) without
// `releases/` yet.
static int has_legacy_flat_files(const wchar_t *dir) {
  wchar_t probe[MAX_PATH * 2];
  _snwprintf(probe, MAX_PATH * 2, L"%ls\\resources", dir);
  if (GetFileAttributesW(probe) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(probe, MAX_PATH * 2, L"%ls\\core.hbc", dir);
  if (GetFileAttributesW(probe) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(probe, MAX_PATH * 2, L"%ls\\stillfail_engine.dll", dir);
  if (GetFileAttributesW(probe) != INVALID_FILE_ATTRIBUTES) return 1;
  return 0;
}

// Move legacy flat files in `dir` aside into `legacy_dir`, preserving `releases\`.
static void move_legacy_flat_aside(const wchar_t *dir, const wchar_t *legacy_dir) {
  SHCreateDirectoryExW(NULL, legacy_dir, NULL);
  wchar_t glob[MAX_PATH * 2], src[MAX_PATH * 2], dst[MAX_PATH * 2];
  _snwprintf(glob, MAX_PATH * 2, L"%ls\\*", dir);
  WIN32_FIND_DATAW e;
  HANDLE h = FindFirstFileW(glob, &e);
  if (h == INVALID_HANDLE_VALUE) return;
  do {
    if (!wcscmp(e.cFileName, L".") || !wcscmp(e.cFileName, L"..")) continue;
    if (!_wcsicmp(e.cFileName, L"releases")) continue;
    if (!_wcsnicmp(e.cFileName, L".legacy-", 8)) continue;
    _snwprintf(src, MAX_PATH * 2, L"%ls\\%ls", dir, e.cFileName);
    _snwprintf(dst, MAX_PATH * 2, L"%ls\\%ls", legacy_dir, e.cFileName);
    MoveFileExW(src, dst, MOVEFILE_REPLACE_EXISTING);
  } while (FindNextFileW(h, &e));
  FindClose(h);
}

// Parse `VERSION=0.1.<N>` from a legacy `<install_dir>\setup.env` file, returning `<N>` or 0 if absent/invalid.
static uint64_t read_legacy_setup_env_build(const wchar_t *dir) {
  wchar_t envp[MAX_PATH * 2];
  _snwprintf(envp, MAX_PATH * 2, L"%ls\\setup.env", dir);
  size_t en = 0;
  unsigned char *eb = read_all(envp, &en);
  if (!eb) return 0;
  wchar_t buf[4096];
  int w = MultiByteToWideChar(CP_UTF8, 0, (const char *)eb, (int)en, buf, 4095);
  free(eb);
  buf[w > 0 ? w : 0] = 0;
  uint64_t found = 0;
  for (const wchar_t *l = buf; *l;) {
    const wchar_t *end = wcschr(l, L'\n');
    size_t n = end ? (size_t)(end - l) : wcslen(l);
    if (n > 8 && !wcsncmp(l, L"VERSION=", 8)) {
      wchar_t ver[64];
      size_t v = n - 8;
      if (v >= 64) v = 63;
      wcsncpy_s(ver, 64, l + 8, v);
      while (v > 0 && (ver[v - 1] == L'\r' || ver[v - 1] == L' ')) ver[--v] = 0;
      found = parse_build_number(ver);
      break;
    }
    l += n + (end ? 1 : 0);
  }
  return found;
}

// Recursively copy legacy flat install files from `src_dir` into `dst_dir` (excluding `releases`, `.legacy-*`,
// `*.old-*`, `*.new-*`, and never following reparse points), checking every copy result. Used during first-time
// migration so the working flat install stays 100% intact if `stage-slot` or root placement fails.
static int copy_legacy_flat_tree(const wchar_t *src_dir, const wchar_t *dst_dir, int top_level) {
  if (SHCreateDirectoryExW(NULL, dst_dir, NULL) != ERROR_SUCCESS &&
      GetFileAttributesW(dst_dir) == INVALID_FILE_ATTRIBUTES) {
    return 0;
  }
  wchar_t glob[MAX_PATH * 2], src[MAX_PATH * 2], dst[MAX_PATH * 2];
  _snwprintf(glob, MAX_PATH * 2, L"%ls\\*", src_dir);
  WIN32_FIND_DATAW e;
  HANDLE h = FindFirstFileW(glob, &e);
  if (h == INVALID_HANDLE_VALUE) return 0;
  int ok = 1;
  do {
    if (!wcscmp(e.cFileName, L".") || !wcscmp(e.cFileName, L"..")) continue;
    if (e.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) continue;
    if (top_level) {
      if (!_wcsicmp(e.cFileName, L"releases")) continue;
      if (!_wcsnicmp(e.cFileName, L".legacy-", 8)) continue;
      if (wcsstr(e.cFileName, L".old-") || wcsstr(e.cFileName, L".new-")) continue;
    }
    _snwprintf(src, MAX_PATH * 2, L"%ls\\%ls", src_dir, e.cFileName);
    _snwprintf(dst, MAX_PATH * 2, L"%ls\\%ls", dst_dir, e.cFileName);
    if (e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
      if (!copy_legacy_flat_tree(src, dst, 0)) {
        ok = 0;
        break;
      }
    } else {
      if (!CopyFileW(src, dst, FALSE)) {
        ok = 0;
        break;
      }
    }
  } while (FindNextFileW(h, &e));
  FindClose(h);
  return ok;
}

// Restore files previously moved into `legacy_dir` back into `dir` on a post-stage root placement failure.
static void restore_legacy_flat_from(const wchar_t *legacy_dir, const wchar_t *dir) {
  wchar_t glob[MAX_PATH * 2], src[MAX_PATH * 2], dst[MAX_PATH * 2];
  _snwprintf(glob, MAX_PATH * 2, L"%ls\\*", legacy_dir);
  WIN32_FIND_DATAW e;
  HANDLE h = FindFirstFileW(glob, &e);
  if (h == INVALID_HANDLE_VALUE) return;
  do {
    if (!wcscmp(e.cFileName, L".") || !wcscmp(e.cFileName, L"..")) continue;
    _snwprintf(src, MAX_PATH * 2, L"%ls\\%ls", legacy_dir, e.cFileName);
    _snwprintf(dst, MAX_PATH * 2, L"%ls\\%ls", dir, e.cFileName);
    MoveFileExW(src, dst, MOVEFILE_REPLACE_EXISTING);
  } while (FindNextFileW(h, &e));
  FindClose(h);
  RemoveDirectoryW(legacy_dir);
}

// Whether two files on disk have identical byte contents.
static int files_equal(const wchar_t *a, const wchar_t *b) {
  size_t na = 0, nb = 0;
  unsigned char *ba = read_all(a, &na);
  unsigned char *bb = ba ? read_all(b, &nb) : NULL;
  int same = ba && bb && na == nb && (na == 0 || memcmp(ba, bb, na) == 0);
  free(ba);
  free(bb);
  return same;
}

// Whether every file in `slot_stage` already exists and is byte-identical in `slot_final` (with marker present).
static int slot_matches_stage(const wchar_t *slot_final, const wchar_t *slot_stage) {
  wchar_t mark[MAX_PATH * 2], glob[MAX_PATH * 2], sf[MAX_PATH * 2], df[MAX_PATH * 2];
  _snwprintf(mark, MAX_PATH * 2, L"%ls\\.updater-slot-verified", slot_final);
  if (GetFileAttributesW(mark) == INVALID_FILE_ATTRIBUTES) return 0;
  _snwprintf(glob, MAX_PATH * 2, L"%ls\\*", slot_stage);
  WIN32_FIND_DATAW e;
  HANDLE h = FindFirstFileW(glob, &e);
  if (h == INVALID_HANDLE_VALUE) return 0;
  int same = 1;
  do {
    if (!wcscmp(e.cFileName, L".") || !wcscmp(e.cFileName, L"..")) continue;
    if (e.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
    _snwprintf(sf, MAX_PATH * 2, L"%ls\\%ls", slot_stage, e.cFileName);
    _snwprintf(df, MAX_PATH * 2, L"%ls\\%ls", slot_final, e.cFileName);
    if (!files_equal(sf, df)) {
      same = 0;
      break;
    }
  } while (FindNextFileW(h, &e));
  FindClose(h);
  return same;
}

// Read numeric build (`HIWORD(dwFileVersionLS)`) from a PE executable's VS_FIXEDFILEINFO (0 if unreadable).
static uint64_t read_pe_build_number(const wchar_t *exe_path) {
  DWORD ignored = 0, n = GetFileVersionInfoSizeW(exe_path, &ignored);
  if (!n) return 0;
  void *info = malloc(n);
  if (!info) return 0;
  VS_FIXEDFILEINFO *fixed = NULL;
  UINT fn = 0;
  uint64_t out = 0;
  if (GetFileVersionInfoW(exe_path, 0, n, info) && VerQueryValueW(info, L"\\", (void **)&fixed, &fn) && fixed) {
    out = (uint64_t)HIWORD(fixed->dwFileVersionLS);
  }
  free(info);
  return out;
}

static int run_hidden_ex(const wchar_t *command, DWORD ms, DWORD *start_err, int *timed_out);
static int run_hidden(const wchar_t *command, DWORD ms);

static int install(int silent, int run_after, const wchar_t *dir_given, DWORD wait_pid) {
  wchar_t local[MAX_PATH], key[256], path[MAX_PATH * 2];
  known(&FOLDERID_LocalAppData, local);
  if (dir_given) {
    lstrcpynW(install_dir, dir_given, MAX_PATH);
  } else {
    _snwprintf(install_dir, MAX_PATH, L"%ls\\Programs\\%ls", local, dir_name);
  }

  uint64_t build_num = parse_build_number(version);
  if (build_num == 0) {
    say(L"invalid VERSION %ls", version);
    return 1;
  }

  // Serialize concurrent setup/updater runs via a per-app Named Mutex.
  wchar_t mname[256];
  _snwprintf(mname, 256, L"Local\\mbui-setup-%ls", app_id[0] ? app_id : dir_name);
  HANDLE mutex = CreateMutexW(NULL, FALSE, mname);
  if (mutex) {
    DWORD mw = WaitForSingleObject(mutex, 30000);
    if (mw != WAIT_OBJECT_0 && mw != WAIT_ABANDONED) {
      say(L"another installer is running for %ls", app_name);
      CloseHandle(mutex);
      return 1;
    }
  }

  int fresh = GetFileAttributesW(install_dir) == INVALID_FILE_ATTRIBUTES;
  say(L"%ls %ls into %ls (%ls)", app_name, version, install_dir, fresh ? L"first" : L"over what is there");
  if (!silent) CloseHandle(CreateThread(NULL, 0, window_thread, NULL, 0, NULL));

  int rc = 1;
  wchar_t releases_dir[MAX_PATH * 2], slot_stage[MAX_PATH * 2], slot_final[MAX_PATH * 2];
  _snwprintf(releases_dir, MAX_PATH * 2, L"%ls\\releases", install_dir);
  _snwprintf(slot_stage, MAX_PATH * 2, L"%ls\\%llu.staging-%lu", releases_dir, (unsigned long long)build_num, GetCurrentProcessId());
  _snwprintf(slot_final, MAX_PATH * 2, L"%ls\\%llu", releases_dir, (unsigned long long)build_num);

  SHCreateDirectoryExW(NULL, releases_dir, NULL);
  remove_tree(slot_stage);
  if (SHCreateDirectoryExW(NULL, slot_stage, NULL) != ERROR_SUCCESS && GetFileAttributesW(slot_stage) == INVALID_FILE_ATTRIBUTES) {
    say(L"cannot create slot staging dir %ls (%lu)", slot_stage, GetLastError());
    goto done;
  }

  // Extract immutable release slot files into `releases\<build>.staging-<pid>\` (never touching any running slot!).
  const entry *stub_entry = NULL;
  const entry *updater_entry = NULL;
  const entry *setup_env_entry = NULL;
  for (int i = 0; i < nentries; i++) {
    if (!_wcsicmp(entries[i].name, L"_launcher_stub.exe")) {
      stub_entry = &entries[i];
      continue;
    }
    if (!_wcsicmp(entries[i].name, L"stillfail-updater.exe")) {
      updater_entry = &entries[i];
    }
    if (!_wcsicmp(entries[i].name, L"setup.env")) {
      setup_env_entry = &entries[i];
    }
    _snwprintf(path, MAX_PATH * 2, L"%ls\\%ls", slot_stage, entries[i].name);
    if (!write_all(path, entries[i].data, entries[i].size)) {
      say(L"%ls not written (%lu)", path, GetLastError());
      remove_tree(slot_stage);
      goto done;
    }
  }
  if (!stub_entry || !updater_entry) {
    say(L"installer payload missing launcher stub or updater helper");
    remove_tree(slot_stage);
    goto done;
  }

  // First-time migration from ANY legacy flat install (pre-slot mbui OR Electron `resources\`): COPY (never move!)
  // the existing working install into `releases\<legacy_build>\` BEFORE calling `stage-slot --prev-build <lb>` so
  // (1) if `stage-slot` fails, the original root install stays 100% untouched and runnable, and (2) if the first
  // slot build crashes on launch, `launch-slot` automatically rolls back and relaunches the preserved legacy app.
  // Fail closed: if a runnable legacy install is present and backing it up into an executable rollback slot fails,
  // abort immediately without calling `stage-slot` or touching the working legacy files.
  uint64_t legacy_prev_build = 0;
  int created_legacy_slot = 0;
  wchar_t legacy_prev_slot[MAX_PATH * 2] = L"";
  wchar_t legacy_exe_probe[MAX_PATH * 2];
  _snwprintf(legacy_exe_probe, MAX_PATH * 2, L"%ls\\%ls.exe", install_dir, exe_name);
  if (!fresh && has_legacy_flat_files(install_dir) &&
      GetFileAttributesW(legacy_exe_probe) != INVALID_FILE_ATTRIBUTES) {
    uint64_t lb = read_legacy_setup_env_build(install_dir);
    if (lb == 0 || lb >= build_num) lb = read_pe_build_number(legacy_exe_probe);
    if ((lb == 0 || lb >= build_num) && build_num > 1) lb = 1;
    if (lb > 0 && lb < build_num) {
      wchar_t prev_stage[MAX_PATH * 2], prev_exe[MAX_PATH * 2], prev_marker[MAX_PATH * 2], prev_stage_marker[MAX_PATH * 2];
      _snwprintf(legacy_prev_slot, MAX_PATH * 2, L"%ls\\%llu", releases_dir, (unsigned long long)lb);
      _snwprintf(prev_stage, MAX_PATH * 2, L"%ls\\%llu.staging-%lu", releases_dir, (unsigned long long)lb, GetCurrentProcessId());
      _snwprintf(prev_exe, MAX_PATH * 2, L"%ls\\%ls.exe", legacy_prev_slot, exe_name);
      _snwprintf(prev_marker, MAX_PATH * 2, L"%ls\\.updater-slot-verified", legacy_prev_slot);
      _snwprintf(prev_stage_marker, MAX_PATH * 2, L"%ls\\.updater-slot-verified", prev_stage);
      // Always refresh `legacy_prev_slot` from the complete runnable flat install before removing flat files,
      // even if a leftover `releases\<lb>` already exists (with or without `.updater-slot-verified`, it may be
      // missing sibling runtime files such as `core.hbc` / DLLs / `resources\`).
      remove_tree(prev_stage);
      char marker_text[128];
      int mlen = snprintf(marker_text, sizeof marker_text, "build=%llu\nsource=legacy-flat\n", (unsigned long long)lb);
      if (copy_legacy_flat_tree(install_dir, prev_stage, 1) &&
          mlen > 0 && write_all(prev_stage_marker, (const uint8_t *)marker_text, (size_t)mlen)) {
        if (GetFileAttributesW(legacy_prev_slot) != INVALID_FILE_ATTRIBUTES) {
          remove_tree(legacy_prev_slot);
        }
        if (MoveFileExW(prev_stage, legacy_prev_slot, 0)) {
          created_legacy_slot = 1;
        } else {
          say(L"failed to promote legacy rollback slot %llu (%lu); preserving existing install", (unsigned long long)lb, GetLastError());
          remove_tree(prev_stage);
        }
      } else {
        say(L"failed to copy legacy build %llu into rollback slot (%lu); preserving existing install", (unsigned long long)lb, GetLastError());
        remove_tree(prev_stage);
      }
      if (created_legacy_slot &&
          GetFileAttributesW(prev_exe) != INVALID_FILE_ATTRIBUTES &&
          GetFileAttributesW(prev_marker) != INVALID_FILE_ATTRIBUTES) legacy_prev_build = lb;
    }
    if (legacy_prev_build == 0) {
      say(L"refusing destructive migration without a verified rollback slot; preserving existing install");
      remove_tree(slot_stage);
      goto done;
    }
  }

  // Check whether `slot_final` already holds a verified, byte-identical copy of EVERY file in `slot_stage`.
  // Only then reuse `slot_final` in place; otherwise promote `slot_stage` -> `slot_final` atomically INSIDE
  // `stage-slot --promote-from` under `updater.lock` (eliminating any GC race and repairing missing/corrupt files).
  int slot_identical = (GetFileAttributesW(slot_final) != INVALID_FILE_ATTRIBUTES) && slot_matches_stage(slot_final, slot_stage);
  if (slot_identical) remove_tree(slot_stage);

  // Run `stage-slot` from a binary outside `slot_stage` so Windows never holds a directory lock on `slot_stage`
  // while `stage-slot --promote-from` atomically renames it into `releases\<build>` under lock. Prefer an
  // already-installed byte-identical `<install_dir>\stillfail-updater.exe` to avoid dropping a fresh unsigned
  // temp executable into `%TEMP%` on every update (which triggers AV/EDR real-time scan locks and cloud delays).
  wchar_t stage_updater[MAX_PATH * 2];
  int wrote_tmp_updater = 0;
  _snwprintf(stage_updater, MAX_PATH * 2, L"%ls\\stillfail-updater.exe", install_dir);
  if (!file_matches_bytes(stage_updater, updater_entry->data, updater_entry->size)) {
    wchar_t tmp_dir[MAX_PATH];
    GetTempPathW(MAX_PATH, tmp_dir);
    _snwprintf(stage_updater, MAX_PATH * 2, L"%lsmbui-stage-updater-%lu.exe", tmp_dir, GetCurrentProcessId());
    if (!write_all(stage_updater, updater_entry->data, updater_entry->size)) {
      say(L"failed to write temporary updater helper %ls (%lu)", stage_updater, GetLastError());
      if (!slot_identical) remove_tree(slot_stage);
      if (created_legacy_slot && legacy_prev_slot[0]) remove_tree(legacy_prev_slot);
      goto done;
    }
    wrote_tmp_updater = 1;
  }

  wchar_t state_dir[MAX_PATH * 2], stage_cmd[MAX_PATH * 8];
  if (app_id[0] && local[0]) _snwprintf(state_dir, MAX_PATH * 2, L"%ls\\%ls\\updater", local, app_id);
  else _snwprintf(state_dir, MAX_PATH * 2, L"%ls\\state", install_dir);
  // Interactive manual runs pass `--clear-quarantine` so a user explicitly running an installer is not
  // blocked by a previous automated trial quarantine; silent (`/S`) auto-updates keep quarantine enforced.
  const wchar_t *cq_flag = silent ? L"" : L" --clear-quarantine";
  if (slot_identical) {
    if (legacy_prev_build > 0) {
      _snwprintf(stage_cmd, MAX_PATH * 8,
                 L"\"%ls\" stage-slot --root \"%ls\" --state-dir \"%ls\" --build %llu --prev-build %llu --exe \"%ls.exe\"%ls",
                 stage_updater, install_dir, state_dir, (unsigned long long)build_num, (unsigned long long)legacy_prev_build, exe_name, cq_flag);
    } else {
      _snwprintf(stage_cmd, MAX_PATH * 8,
                 L"\"%ls\" stage-slot --root \"%ls\" --state-dir \"%ls\" --build %llu --exe \"%ls.exe\"%ls",
                 stage_updater, install_dir, state_dir, (unsigned long long)build_num, exe_name, cq_flag);
    }
  } else {
    if (legacy_prev_build > 0) {
      _snwprintf(stage_cmd, MAX_PATH * 8,
                 L"\"%ls\" stage-slot --root \"%ls\" --state-dir \"%ls\" --build %llu --prev-build %llu --promote-from \"%ls\" --exe \"%ls.exe\"%ls",
                 stage_updater, install_dir, state_dir, (unsigned long long)build_num, (unsigned long long)legacy_prev_build, slot_stage, exe_name, cq_flag);
    } else {
      _snwprintf(stage_cmd, MAX_PATH * 8,
                 L"\"%ls\" stage-slot --root \"%ls\" --state-dir \"%ls\" --build %llu --promote-from \"%ls\" --exe \"%ls.exe\"%ls",
                 stage_updater, install_dir, state_dir, (unsigned long long)build_num, slot_stage, exe_name, cq_flag);
    }
  }
  DWORD st_start_err = 0;
  int st_timed_out = 0;
  int st_rc = run_hidden_ex(stage_cmd, 60000, &st_start_err, &st_timed_out);
  if (wrote_tmp_updater) DeleteFileW(stage_updater);
  if (st_rc != 0) {
    if (st_timed_out) {
      say(L"stage-slot timed out after 60000 ms for build %llu; preserving previous release", (unsigned long long)build_num);
    } else if (st_start_err) {
      say(L"stage-slot failed to start for build %llu (win32 error %lu); preserving previous release", (unsigned long long)build_num, (unsigned long)st_start_err);
    } else {
      say(L"stage-slot rejected build %llu (exit %d); preserving previous release", (unsigned long long)build_num, st_rc);
    }
    if (!slot_identical) remove_tree(slot_stage);
    if (created_legacy_slot && legacy_prev_slot[0]) remove_tree(legacy_prev_slot);
    goto done;
  }

  // Seamless migration from legacy flat installs (Electron or pre-slot mbui): stop old processes and move
  // flat files aside into `.legacy-<pid>\` while keeping `releases\` untouched. If placing root files fails,
  // restore the legacy flat files back into `install_dir` so the installation stays runnable.
  wchar_t legacy_dir[MAX_PATH * 2] = L"";
  if (!fresh && has_legacy_flat_files(install_dir)) {
    let_go(install_dir);
    _snwprintf(legacy_dir, MAX_PATH * 2, L"%ls\\.legacy-%lu", install_dir, GetCurrentProcessId());
    move_legacy_flat_aside(install_dir, legacy_dir);
  }

  // Place root files atomically: `stillfail-updater.exe`, `<exe>.exe` (thin stub launcher), `setup.env`, and uninstaller.
  wchar_t updater_dst[MAX_PATH * 2], exe[MAX_PATH * 2], uninstaller[MAX_PATH * 2], self[MAX_PATH * 2];
  _snwprintf(updater_dst, MAX_PATH * 2, L"%ls\\stillfail-updater.exe", install_dir);
  _snwprintf(exe, MAX_PATH * 2, L"%ls\\%ls.exe", install_dir, exe_name);
  _snwprintf(uninstaller, MAX_PATH * 2, L"%ls\\Uninstall %ls.exe", install_dir, app_name);

  if (!atomic_place_root_file(updater_dst, updater_entry->data, updater_entry->size)) {
    say(L"failed to install %ls (%lu)", updater_dst, GetLastError());
    if (legacy_dir[0]) restore_legacy_flat_from(legacy_dir, install_dir);
    goto done;
  }
  if (!atomic_place_root_file(exe, stub_entry->data, stub_entry->size)) {
    say(L"failed to install launcher stub %ls (%lu)", exe, GetLastError());
    if (legacy_dir[0]) restore_legacy_flat_from(legacy_dir, install_dir);
    goto done;
  }
  if (setup_env_entry) {
    _snwprintf(path, MAX_PATH * 2, L"%ls\\setup.env", install_dir);
    atomic_place_root_file(path, setup_env_entry->data, setup_env_entry->size);
  }

  // the uninstaller: this program alone (what it carries left out; zero Security Directory if signed)
  GetModuleFileNameW(NULL, self, MAX_PATH * 2);
  size_t sn = 0, stub = 0, sec_dd = 0;
  unsigned char *me = read_all(self, &sn);
  size_t pend = me ? payload_end_offset(me, sn, &sec_dd) : 0;
  if (me && pend >= 16) {
    memcpy(&stub, me + pend - 16, 8);
    if (sec_dd && sec_dd + 8 <= stub) memset(me + sec_dd, 0, 8);
  }
  if (me) atomic_place_root_file(uninstaller, me, stub ? stub : sn);
  free(me);

  if (legacy_dir[0]) remove_tree(legacy_dir);
  cleanup_stale_root_artifacts(install_dir);
  say(L"its files in place (slot %llu)", (unsigned long long)build_num);

  // the uninstall entry: the one the desktop app's installer made (found by where it points), else this one's
  uninstall_key_of(install_dir, key, 256);
  if (!key[0]) lstrcpynW(key, app_id, 256);
  wchar_t sub[400];
  _snwprintf(sub, 400, L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\%ls", key);
  HKEY k;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, sub, 0, NULL, 0, KEY_SET_VALUE, NULL, &k, NULL) == ERROR_SUCCESS) {
    wchar_t v[MAX_PATH * 3];
    _snwprintf(v, MAX_PATH * 3, L"%ls %ls", app_name, version);
    reg_str(k, L"DisplayName", v);
    reg_str(k, L"DisplayVersion", version);
    reg_str(k, L"Publisher", L"still.fail");
    reg_str(k, L"InstallLocation", install_dir);
    _snwprintf(v, MAX_PATH * 3, L"%ls,0", exe);
    reg_str(k, L"DisplayIcon", v);
    _snwprintf(v, MAX_PATH * 3, L"\"%ls\" --uninstall", uninstaller);
    reg_str(k, L"UninstallString", v);
    _snwprintf(v, MAX_PATH * 3, L"\"%ls\" --uninstall /S", uninstaller);
    reg_str(k, L"QuietUninstallString", v);
    DWORD one = 1;
    RegSetValueExW(k, L"NoModify", 0, REG_DWORD, (const BYTE *)&one, sizeof one);
    RegSetValueExW(k, L"NoRepair", 0, REG_DWORD, (const BYTE *)&one, sizeof one);
    RegCloseKey(k);
  }
  // the start menu's shortcut where there is none (the desktop app's installer's is to the same program), the
  // desktop's on a first install
  CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
  wchar_t lnk[MAX_PATH * 2], folder[MAX_PATH];
  known(&FOLDERID_Programs, folder);
  rename_preview_shortcut(folder, exe);
  _snwprintf(lnk, MAX_PATH * 2, L"%ls\\%ls.lnk", folder, app_name);
  if (GetFileAttributesW(lnk) == INVALID_FILE_ATTRIBUTES) say(L"the start menu's shortcut %ls", shortcut(lnk, exe) ? L"made" : L"not made");
  known(&FOLDERID_Desktop, folder);
  rename_preview_shortcut(folder, exe);
  if (fresh) {
    _snwprintf(lnk, MAX_PATH * 2, L"%ls\\%ls.lnk", folder, app_name);
    if (GetFileAttributesW(lnk) == INVALID_FILE_ATTRIBUTES) shortcut(lnk, exe);
  }
  SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, NULL, NULL);
  if (shown) PostMessageW(shown, WM_CLOSE, 0, 0);
  if (run_after || !silent) {
    // Wait for the previous app process (if handed off via `--wait-pid`), or stop any already-running slot
    // on a manual/interactive reinstall so the newly launched slot does not hand focus back to an older slot.
    // If `--wait-pid` times out, abort relaunch cleanly (leaving the slot staged for the next launch) so the
    // new trial never races the live old instance and gets falsely quarantined.
    int launch_ok = 1;
    if (wait_pid) {
      HANDLE wp = OpenProcess(SYNCHRONIZE, FALSE, wait_pid);
      if (wp) {
        DWORD wr = WaitForSingleObject(wp, 15000);
        CloseHandle(wp);
        if (wr == WAIT_TIMEOUT) {
          say(L"previous process %lu did not exit in 15s; leaving slot %llu staged for next launch", (unsigned long)wait_pid, (unsigned long long)build_num);
          launch_ok = 0;
        }
      }
    } else if (!fresh) {
      end_running(install_dir);
    }
    if (launch_ok) {
      STARTUPINFOW si = {sizeof si};
      PROCESS_INFORMATION pi;
      wchar_t command[MAX_PATH * 2 + 4];
      _snwprintf(command, MAX_PATH * 2 + 4, L"\"%ls\"", exe);
      // opened as the person opens it (through the thin stub -> `stillfail-updater launch-slot`): with their own
      // environment, not the one of what ran this installer.
      void *env = NULL;
      HANDLE token = NULL;
      if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &token)) {
        if (!CreateEnvironmentBlock(&env, token, FALSE)) env = NULL;
        CloseHandle(token);
      }
      BOOL opened = CreateProcessW(exe, command, NULL, NULL, FALSE, env ? CREATE_UNICODE_ENVIRONMENT : 0, env, install_dir, &si, &pi);
      if (env) DestroyEnvironmentBlock(env);
      if (opened) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        say(L"%ls opened", exe);
      } else {
        say(L"%ls not opened (%lu)", exe, GetLastError());
      }
    }
  }
  rc = 0;
done:
  if (shown) PostMessageW(shown, WM_CLOSE, 0, 0);
  if (mutex) {
    ReleaseMutex(mutex);
    CloseHandle(mutex);
  }
  return rc;
}

// ---- uninstalling ----

// (run from where it is put: its folder cannot go while it runs from it, so from a copy in the temporary folder)
static int uninstall(int silent, int from_copy) {
  wchar_t self[MAX_PATH * 2], dir[MAX_PATH * 2];
  GetModuleFileNameW(NULL, self, MAX_PATH * 2);
  lstrcpynW(dir, self, MAX_PATH * 2);
  if (wcsrchr(dir, L'\\')) *wcsrchr(dir, L'\\') = 0;
  if (!from_copy) {
    wchar_t tmp[MAX_PATH], copy[MAX_PATH * 2], command[MAX_PATH * 6];
    GetTempPathW(MAX_PATH, tmp);
    _snwprintf(copy, MAX_PATH * 2, L"%lsstillfail-uninstall-%lu.exe", tmp, GetCurrentProcessId());
    if (!CopyFileW(self, copy, FALSE)) return 1;
    _snwprintf(command, MAX_PATH * 6, L"\"%ls\" --uninstall-from \"%ls\" --after %lu%ls", copy, dir, GetCurrentProcessId(),
               silent ? L" /S" : L"");
    STARTUPINFOW si = {sizeof si};
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(copy, command, NULL, NULL, FALSE, 0, NULL, tmp, &si, &pi)) return 1;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
  }
  return 0;
}

// `command` run with no window, waited for (`ms` at most): its exit code, or -1 where it did not start or end in time.
// Retries `CreateProcessW` boundedly on transient AV/EDR scanner locks (`ERROR_SHARING_VIOLATION`, `ERROR_ACCESS_DENIED`,
// `ERROR_LOCK_VIOLATION`) and terminates the child on timeout so it cannot leak file or lock handles.
static int run_hidden_ex(const wchar_t *command, DWORD ms, DWORD *start_err, int *timed_out) {
  if (start_err) *start_err = 0;
  if (timed_out) *timed_out = 0;
  size_t cmd_len = wcslen(command) + 1;
  wchar_t *cmd_buf = (wchar_t *)malloc(cmd_len * sizeof(wchar_t));
  if (!cmd_buf) {
    if (start_err) *start_err = ERROR_OUTOFMEMORY;
    return -1;
  }
  STARTUPINFOW si = {sizeof si};
  PROCESS_INFORMATION pi;
  BOOL created = FALSE;
  DWORD last_err = 0;
  DWORD delay = 100;
  for (ULONGLONG t0 = GetTickCount64();;) {
    memcpy(cmd_buf, command, cmd_len * sizeof(wchar_t));
    created = CreateProcessW(NULL, cmd_buf, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
    if (created) break;
    last_err = GetLastError();
    if (last_err != ERROR_SHARING_VIOLATION && last_err != ERROR_ACCESS_DENIED && last_err != ERROR_LOCK_VIOLATION) break;
    if (GetTickCount64() - t0 >= 10000) break;
    Sleep(delay);
    if (delay < 500) delay *= 2;
  }
  free(cmd_buf);
  if (!created) {
    if (start_err) *start_err = last_err;
    return -1;
  }
  DWORD code = (DWORD)-1;
  DWORD wr = WaitForSingleObject(pi.hProcess, ms);
  if (wr == WAIT_OBJECT_0) {
    GetExitCodeProcess(pi.hProcess, &code);
  } else if (wr == WAIT_TIMEOUT) {
    if (timed_out) *timed_out = 1;
    TerminateProcess(pi.hProcess, 1);
    WaitForSingleObject(pi.hProcess, 5000);
  } else if (start_err) {
    *start_err = GetLastError();
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return (int)code;
}

static int run_hidden(const wchar_t *command, DWORD ms) {
  return run_hidden_ex(command, ms, NULL, NULL);
}

// Reads `APP_ID=<val>` from `<dir>\setup.env` into `out` (UTF-8), returning 1 if found.
static int read_dir_app_id(const wchar_t *dir, char *out, size_t cap) {
  if (!dir || !*dir || !out || cap == 0) return 0;
  out[0] = 0;
  wchar_t envp[MAX_PATH * 2];
  _snwprintf(envp, MAX_PATH * 2, L"%ls\\setup.env", dir);
  size_t en = 0;
  unsigned char *eb = read_all(envp, &en);
  if (!eb) return 0;
  const char *s = (const char *)eb;
  size_t pos = 0;
  int found = 0;
  while (pos < en) {
    size_t end = pos;
    while (end < en && s[end] != '\n') end++;
    size_t len = end - pos;
    while (len > 0 && (s[pos + len - 1] == '\r' || s[pos + len - 1] == ' ')) len--;
    if (len > 7 && memcmp(s + pos, "APP_ID=", 7) == 0) {
      size_t vlen = len - 7;
      if (vlen >= cap) vlen = cap - 1;
      memcpy(out, s + pos + 7, vlen);
      out[vlen] = 0;
      found = 1;
      break;
    }
    pos = end + 1;
  }
  free(eb);
  return found;
}

static void record_other_brand(const char *self8, const wchar_t *cand_dir, const wchar_t *reg_key,
                               const wchar_t *display_name, const wchar_t *uninstall_cmd, int fallback_brand,
                               int *other_stillfail, int *other_monoid) {
  if (!cand_dir || !*cand_dir) return;
  char cand8[MAX_PATH * 4];
  wide_to_utf8(cand_dir, cand8, sizeof cand8);
  if (!cand8[0] || station_dirs_equal(self8, cand8)) return;
  DWORD attrs = GetFileAttributesW(cand_dir);
  if (attrs == INVALID_FILE_ATTRIBUTES || !(attrs & FILE_ATTRIBUTE_DIRECTORY)) return;
  char cid[128] = "";
  int brand = 0;
  if (read_dir_app_id(cand_dir, cid, sizeof cid)) {
    brand = station_app_brand(cid);
  } else {
    if (reg_key && *reg_key) {
      char key8[256];
      wide_to_utf8(reg_key, key8, sizeof key8);
      brand = station_app_brand(key8);
    }
    if (brand == 0 && ((display_name && *display_name) || (uninstall_cmd && *uninstall_cmd))) {
      char disp8[256], uninst8[MAX_PATH * 4];
      wide_to_utf8(display_name, disp8, sizeof disp8);
      wide_to_utf8(uninstall_cmd, uninst8, sizeof uninst8);
      brand = station_legacy_product_brand(disp8, uninst8);
    }
    if (brand == 0) brand = fallback_brand;
  }
  if (brand == 1) *other_stillfail = 1;
  else if (brand == 2) *other_monoid = 1;
}

// Scans HKCU\...\Uninstall and default/sibling folders (before this app removes its own Uninstall entry) to detect
// whether any other still.fail or monoid desktop release remains installed.
static void scan_other_desktop_apps(const wchar_t *self_dir, int *other_stillfail, int *other_monoid) {
  *other_stillfail = 0;
  *other_monoid = 0;
  char self8[MAX_PATH * 4];
  wide_to_utf8(self_dir, self8, sizeof self8);

  HKEY root;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", 0, KEY_READ, &root) == ERROR_SUCCESS) {
    wchar_t name[256];
    for (DWORD i = 0;; i++) {
      DWORD n = 256;
      if (RegEnumKeyExW(root, i, name, &n, NULL, NULL, NULL, NULL) != ERROR_SUCCESS) break;
      wchar_t where[MAX_PATH * 2] = L"", uninst[MAX_PATH * 2] = L"", disp[256] = L"";
      DWORD wn = sizeof where, un = sizeof uninst, dn = sizeof disp;
      RegGetValueW(root, name, L"InstallLocation", RRF_RT_REG_SZ, NULL, where, &wn);
      RegGetValueW(root, name, L"UninstallString", RRF_RT_REG_SZ, NULL, uninst, &un);
      RegGetValueW(root, name, L"DisplayName", RRF_RT_REG_SZ, NULL, disp, &dn);
      if (where[0]) {
        record_other_brand(self8, where, name, disp, uninst, 0, other_stillfail, other_monoid);
      } else if (uninst[0]) {
        const wchar_t *p = uninst[0] == L'"' ? uninst + 1 : uninst;
        wchar_t exe_dir[MAX_PATH * 2];
        lstrcpynW(exe_dir, p, MAX_PATH * 2);
        wchar_t *q = wcschr(exe_dir, L'"');
        if (q) *q = 0;
        wchar_t *slash = wcsrchr(exe_dir, L'\\');
        if (slash) {
          *slash = 0;
          record_other_brand(self8, exe_dir, name, disp, uninst, 0, other_stillfail, other_monoid);
        }
      }
    }
    RegCloseKey(root);
  }

  // Fallback: check sibling folders beside `self_dir` and under `%LOCALAPPDATA%\Programs` in case a registry entry is missing.
  static const struct {
    const wchar_t *leaf;
    int brand;
  } known_dirs[] = {
      {L"stillfail", 1},
      {L"stillfail-beta", 1},
      {L"monoid", 2},
      {L"monoid-beta", 2},
  };
  wchar_t bases[2][MAX_PATH * 2];
  int nbases = 0;
  lstrcpynW(bases[0], self_dir, MAX_PATH * 2);
  size_t slen = wcslen(bases[0]);
  while (slen > 0 && (bases[0][slen - 1] == L'\\' || bases[0][slen - 1] == L'/')) bases[0][--slen] = 0;
  wchar_t *sep = wcsrchr(bases[0], L'\\');
  if (sep) {
    *sep = 0;
    nbases = 1;
  }
  wchar_t local_app[MAX_PATH] = L"";
  known(&FOLDERID_LocalAppData, local_app);
  if (local_app[0]) {
    _snwprintf(bases[nbases], MAX_PATH * 2, L"%ls\\Programs", local_app);
    nbases++;
  }
  for (int b = 0; b < nbases; b++) {
    for (int k = 0; k < 4; k++) {
      wchar_t cand[MAX_PATH * 2];
      _snwprintf(cand, MAX_PATH * 2, L"%ls\\%ls", bases[b], known_dirs[k].leaf);
      record_other_brand(self8, cand, NULL, NULL, NULL, known_dirs[k].brand, other_stillfail, other_monoid);
    }
  }
}

// This machine's station goes with the app that looked after it (the app's 卸载本机 Station, the same: the scheduled
// task would otherwise run it at every sign-in with no app to stop it): still.fail's and monoid's apps, stable or beta,
// never the preview (fail.still.mbui), which looks after none. Uninstalling still.fail/youdid.wtf leaves `.stillfail`
// alone if another still.fail OR monoid desktop app is installed, or if `.stillfail/mesh/cloud.json` already points at
// monoid. Its data stays, said taken away, as the question said (「你的对话和设置会留着」).
static void station_with_app(const wchar_t *dir, int other_stillfail, int other_monoid) {
  (void)dir;
  char app_id8[256];
  wide_to_utf8(app_id, app_id8, sizeof app_id8);
  int brand = station_app_brand(app_id8);
  if (brand == 0) return;
  const wchar_t *id = brand == 1 ? L"stillfail" : L"monoid";
  const wchar_t *name = brand == 1 ? L"still.fail" : L"monoid";
  const wchar_t *home = _wgetenv(L"USERPROFILE");
  if (!home || !*home) return;
  wchar_t data[MAX_PATH * 2], app[MAX_PATH * 2], cloud_path[MAX_PATH * 2], query[MAX_PATH];
  _snwprintf(data, MAX_PATH * 2, L"%ls\\.%ls", home, id);
  _snwprintf(cloud_path, MAX_PATH * 2, L"%ls\\mesh\\cloud.json", data);
  int cloud_is_monoid = 0;
  size_t cn = 0;
  unsigned char *cb = read_all(cloud_path, &cn);
  if (cb) {
    cb[cn] = 0;
    cloud_is_monoid = station_cloud_json_is_monoid((const char *)cb);
    free(cb);
  }
  if (!station_with_app_should_uninstall(app_id8, other_stillfail, other_monoid, cloud_is_monoid)) {
    say(L"%ls's station left as it is (other_stillfail=%d other_monoid=%d cloud_monoid=%d)", data, other_stillfail, other_monoid, cloud_is_monoid);
    return;
  }
  _snwprintf(app, MAX_PATH * 2, L"%ls\\app", data);
  _snwprintf(query, MAX_PATH, L"schtasks.exe /Query /TN \"%ls station\"", name);
  if (GetFileAttributesW(app) == INVALID_FILE_ATTRIBUTES && run_hidden(query, 30000) != 0) return;
  int u = WideCharToMultiByte(CP_UTF8, 0, data, -1, NULL, 0, NULL, NULL);
  char *d8 = (char *)malloc((size_t)u + 1);
  if (!d8) return;
  WideCharToMultiByte(CP_UTF8, 0, data, -1, d8, u, NULL, NULL);
  char *c8 = station_uninstall_command(d8);
  free(d8);
  if (!c8) return;
  int w = MultiByteToWideChar(CP_UTF8, 0, c8, -1, NULL, 0);
  wchar_t *command = (wchar_t *)calloc((size_t)w + 1, sizeof(wchar_t));
  if (command) {
    MultiByteToWideChar(CP_UTF8, 0, c8, -1, command, w);
    say(L"%ls's station taken away: exit %d", data, run_hidden(command, 120000));
    free(command);
  }
  free(c8);
}

static int uninstall_from(const wchar_t *dir, int silent, DWORD after) {
  lstrcpynW(install_dir, dir, MAX_PATH);
  // (the uninstaller in the folder, which started this copy, ended first: its own file is the folder's too)
  if (after) {
    HANDLE p = OpenProcess(SYNCHRONIZE, FALSE, after);
    if (p) WaitForSingleObject(p, 30000), CloseHandle(p);
  }
  // what it is: the words it was put there with (setup.env, kept in the folder)
  wchar_t exe[MAX_PATH * 2], envp[MAX_PATH * 2], schemes[256];
  _snwprintf(envp, MAX_PATH * 2, L"%ls\\setup.env", dir);
  size_t en = 0;
  unsigned char *eb = read_all(envp, &en);
  if (eb) {
    int w = MultiByteToWideChar(CP_UTF8, 0, (const char *)eb, (int)en, env_text, 4095);
    env_text[w > 0 ? w : 0] = 0;
    free(eb);
  }
  env_get(L"APP_NAME", app_name, 128);
  env_get(L"APP_ID", app_id, 128);
  env_get(L"EXE", exe_name, 128);
  env_get(L"SCHEMES", schemes, 256);
  if (!app_name[0]) return 1;
  if (!silent) {
    int zh = PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_CHINESE;
    wchar_t q[256];
    _snwprintf(q, 256, zh ? L"要从这台电脑上移除 %ls 吗？你的对话和设置会留着。" : L"Remove %ls from this PC? Your chats and settings are kept.", app_name);
    if (MessageBoxW(NULL, q, app_name, MB_OKCANCEL | MB_ICONQUESTION) != IDOK) return 0;
  }
  int other_stillfail = 0, other_monoid = 0;
  scan_other_desktop_apps(dir, &other_stillfail, &other_monoid);
  end_running(dir);
  wchar_t key[256], sub[400];
  uninstall_key_of(dir, key, 256);
  if (key[0]) {
    _snwprintf(sub, 400, L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\%ls", key);
    RegDeleteTreeW(HKEY_CURRENT_USER, sub);
  }
  // its links, where they open its program (the app claims them as it starts), and its id's name for the system
  _snwprintf(exe, MAX_PATH * 2, L"%ls\\%ls.exe", dir, exe_name);
  for (wchar_t *p = schemes, *next = NULL, *t = wcstok_s(p, L",", &next); t; t = wcstok_s(NULL, L",", &next)) {
    wchar_t cmd[MAX_PATH * 3] = L"";
    DWORD cn = sizeof cmd;
    _snwprintf(sub, 400, L"Software\\Classes\\%ls\\shell\\open\\command", t);
    if (RegGetValueW(HKEY_CURRENT_USER, sub, NULL, RRF_RT_REG_SZ, NULL, cmd, &cn) == ERROR_SUCCESS && wcsstr(cmd, dir)) {
      _snwprintf(sub, 400, L"Software\\Classes\\%ls", t);
      RegDeleteTreeW(HKEY_CURRENT_USER, sub);
    }
  }
  if (app_id[0]) {
    _snwprintf(sub, 400, L"Software\\Classes\\AppUserModelId\\%ls", app_id);
    RegDeleteTreeW(HKEY_CURRENT_USER, sub);
  }
  // its shortcuts
  wchar_t folder[MAX_PATH], lnk[MAX_PATH * 2];
  REFKNOWNFOLDERID places[] = {&FOLDERID_Programs, &FOLDERID_Desktop};
  for (int i = 0; i < 2; i++) {
    known(places[i], folder);
    _snwprintf(lnk, MAX_PATH * 2, L"%ls\\%ls.lnk", folder, app_name);
    DeleteFileW(lnk);
  }
  station_with_app(dir, other_stillfail, other_monoid);
  remove_tree(dir);
  // Clear install-slot metadata (`state.json`, `lkg.json`) since `releases\` was removed, keeping user chats/settings.
  if (app_id[0]) {
    wchar_t local[MAX_PATH], sp[MAX_PATH * 2];
    known(&FOLDERID_LocalAppData, local);
    if (local[0]) {
      _snwprintf(sp, MAX_PATH * 2, L"%ls\\%ls\\updater\\state.json", local, app_id);
      DeleteFileW(sp);
      _snwprintf(sp, MAX_PATH * 2, L"%ls\\%ls\\updater\\lkg.json", local, app_id);
      DeleteFileW(sp);
    }
  }
  SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, NULL, NULL);
  say(L"%ls removed", dir);
  // this copy goes as the system next cleans the temporary folder
  return 0;
}

int wmain(int argc, wchar_t **argv) {
  // (a console's, where it was started from one and given nothing to write to: a script's own as it gave it)
  HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
  if ((!out || out == INVALID_HANDLE_VALUE) && AttachConsole(ATTACH_PARENT_PROCESS)) {
    FILE *f;
    freopen_s(&f, "CONOUT$", "w", stdout);
  }
  if (argc >= 2 && !wcscmp(argv[1], L"--pack")) return pack(argc, argv);
  if (argc >= 3 && !wcscmp(argv[1], L"--raw")) return raw(argv[2]);
  int silent = 0, run_after = 0, remove = 0;
  const wchar_t *dir_given = NULL, *from = NULL;
  DWORD after = 0, wait_pid = 0;
  for (int i = 1; i < argc; i++) {
    if (!_wcsicmp(argv[i], L"/S")) silent = 1;
    else if (!wcscmp(argv[i], L"--force-run")) run_after = 1;
    else if (!wcscmp(argv[i], L"--uninstall")) remove = 1;
    else if (!wcscmp(argv[i], L"--uninstall-from") && i + 1 < argc) from = argv[++i];
    else if (!wcscmp(argv[i], L"--after") && i + 1 < argc) after = (DWORD)wcstoul(argv[++i], NULL, 10);
    else if (!wcscmp(argv[i], L"--wait-pid") && i + 1 < argc) wait_pid = (DWORD)wcstoul(argv[++i], NULL, 10);
    else if (!_wcsnicmp(argv[i], L"/D=", 3)) dir_given = argv[i] + 3;
  }
  if (from) return uninstall_from(from, silent, after);
  if (remove) return uninstall(silent, 0);
  size_t stub = 0;
  if (!payload_read(&stub)) {
    MessageBoxW(NULL, L"This installer is damaged: download it again.", L"still.fail", MB_OK | MB_ICONERROR);
    return 1;
  }
  env_get(L"APP_NAME", app_name, 128);
  env_get(L"APP_ID", app_id, 128);
  env_get(L"EXE", exe_name, 128);
  env_get(L"DIR", dir_name, 128);
  env_get(L"VERSION", version, 64);
  if (!app_name[0] || !exe_name[0] || !dir_name[0]) return 1;
  wchar_t tmp[MAX_PATH], logp[MAX_PATH * 2];
  GetTempPathW(MAX_PATH, tmp);
  _snwprintf(logp, MAX_PATH * 2, L"%ls%ls-setup.log", tmp, dir_name);
  log_file = _wfopen(logp, L"w");
  int r = install(silent, run_after, dir_given, wait_pid);
  if (r != 0 && !silent) {
    int zh = PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_CHINESE;
    MessageBoxW(NULL, zh ? L"没能装好，详情见临时文件夹里的安装记录。" : L"It could not be installed: see the log in the temporary folder.", app_name,
                MB_OK | MB_ICONERROR);
  }
  if (log_file) fclose(log_file);
  return r;
}
