// This machine's station on Windows for pure-Pion `stillfail_host`: the app's own native call (`local_station`,
// `local_station_act`), handed to `invar/packages/host` as pure UTF-8 (`station_calls_utf8.h`). A 1:1 port of
// `apps/mbui/src/host/win_station.c` (same states, files, schtasks acts and installer), answering through the
// UTF-8 reply sink instead of MoonBit's UTF-16 strings. Change both together until `apps/mbui` is deleted.
//
// As `stillfail_station_apple.m` has it on the Mac and still.fail's desktop app managed it on Windows (station.ts): its data
// (%USERPROFILE%\.stillfail), whether it runs (run\station.json's pid alive) and by what (the scheduled task the
// installer made, "still.fail station": cloud/src/install-windows.ts; or a process started by hand), its release, whether
// the installer put one there (<data>\app: the desktop app's carried station had none), the workspace its data is in
// (mesh\cloud.json); what is being done to it and what went wrong last. "" where there is neither data nor a task. Its
// acts, on a thread of their own: start, stop, restart (the task's, schtasks; one started by hand only stopped), the
// log or the folder opened, and the station's installer (install.ps1 in PowerShell, as the person would run it: with a
// token a workspace joined, without one the station here brought up to date and run as the task, the desktop app's
// carried one among them).
#include <windows.h>
#include <objbase.h>
#include <shellapi.h>
#include <taskschd.h>
#include <oleauto.h>
#include <wctype.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <limits.h>
// (mbui's mini_json.h by names of this file's own: the core's file, in the same unit before it, has a jget and a jnum
// of its own)
#define jv_free station_jv_free
#define jws station_jws
#define hex4 station_hex4
#define jstr station_jstr
#define jparse station_jparse
#define jget station_jget
#define jtext station_jtext
#define jnum station_jnum
#include "mini_json.h"
#include "post_api.h"
#include "station_home.h"        // monoid fallback to legacy %USERPROFILE%\.stillfail
#include "station_install.h"     // what the installer is handed
#include "station_uninstall.h"   // what takes it away
#include "station_calls_utf8.h"  // the UTF-8 calls handed to the host

extern int32_t mb_win_launch_url(const wchar_t *url);

// What it says changed (a step of the installer, an act done): a message posted on the app's channel for it, which
// builds the next frame whole (@ui.on_message's), as a frame asked for did when this was the host's.
static void station_changed(void) { mb_post("local_station", "{}", 2, NULL, 0); }

// UTF-16 to UTF-8, escaped for a JSON string: appended to `out` (cap bytes in all), its new length (win_life.h's)
static size_t json_put(char *out, size_t o, size_t cap, const WCHAR *s, int n) {
  int u = WideCharToMultiByte(CP_UTF8, 0, s, n, NULL, 0, NULL, NULL);
  char *b = (char *)malloc((size_t)u + 1);
  if (!b) return o;
  WideCharToMultiByte(CP_UTF8, 0, s, n, b, u, NULL, NULL);
  for (int i = 0; i < u && o + 8 < cap; i++) {
    unsigned char c = (unsigned char)b[i];
    if (c == '"' || c == '\\') out[o++] = '\\', out[o++] = (char)c;
    else if (c < 0x20) o += (size_t)snprintf(out + o, cap - o, "\\u%04x", c);
    else out[o++] = (char)c;
  }
  free(b);
  return o;
}

#pragma comment(lib, "taskschd.lib")
#pragma comment(lib, "oleaut32.lib")

// (another product's app, its station's own: MBUI_STATION_ID's directory, MBUI_STATION_NAME's task; cloud/src/
// install-windows.ts names them so, monoid's ~\.monoid and 「monoid station」 beside still.fail's; when a monoid app
// has no ~\.monoid station yet but legacy ~\.stillfail is present, fall back to managing ~\.stillfail and its
// still.fail station task.)
static const WCHAR *station_env(const WCHAR *name, const WCHAR *otherwise) {
  const WCHAR *v = _wgetenv(name);
  return v && *v ? v : otherwise;
}

static SRWLOCK local_lock = SRWLOCK_INIT;
static char local_doing[16];     // what is being done ("": nothing), under local_lock
static WCHAR *local_failed;      // what went wrong last (NULL: nothing), under local_lock
static WCHAR *local_said;        // the last the installer said, under local_lock

static void local_set(WCHAR **at, const WCHAR *s) {
  free(*at);
  *at = s ? _wcsdup(s) : NULL;
}

static void station_env8(const WCHAR *name, char *out, size_t cap) {
  out[0] = 0;
  const WCHAR *v = _wgetenv(name);
  if (!v || !*v) return;
  int n = WideCharToMultiByte(CP_UTF8, 0, v, -1, out, (int)cap, NULL, NULL);
  if (n <= 0) out[0] = 0;
}

// Whether `haystack` (a scheduled task's WorkingDirectory, Path or Arguments) names `dir` at path boundaries.
static int wstr_mentions_dir(const WCHAR *haystack, const WCHAR *dir) {
  if (!haystack || !dir || !*dir) return 0;
  size_t dn = wcslen(dir);
  while (dn > 0 && (dir[dn - 1] == L'\\' || dir[dn - 1] == L'/')) dn--;
  if (dn == 0) return 0;
  size_t hn = wcslen(haystack);
  if (hn < dn) return 0;
  for (size_t i = 0; i + dn <= hn; i++) {
    if (i > 0) {
      WCHAR prev = haystack[i - 1];
      if (prev != L'"' && prev != L' ' && prev != L'\t' && prev != L'=') continue;
    }
    int eq = 1;
    for (size_t j = 0; j < dn; j++) {
      WCHAR a = haystack[i + j] == L'/' ? L'\\' : towlower(haystack[i + j]);
      WCHAR b = dir[j] == L'/' ? L'\\' : towlower(dir[j]);
      if (a != b) {
        eq = 0;
        break;
      }
    }
    if (!eq) continue;
    WCHAR next = haystack[i + dn];
    if (next == 0 || next == L'"' || next == L'\\' || next == L'/' || next == L' ' || next == L'\t') return 1;
  }
  return 0;
}

// Whether registered task `t` has an Exec action whose WorkingDirectory, Path or Arguments targets `data`.
static int task_targets_data(IRegisteredTask *t, const WCHAR *data) {
  ITaskDefinition *def = NULL;
  if (FAILED(t->lpVtbl->get_Definition(t, &def)) || !def) return 0;
  IActionCollection *actions = NULL;
  int matched = 0;
  if (SUCCEEDED(def->lpVtbl->get_Actions(def, &actions)) && actions) {
    long count = 0;
    if (SUCCEEDED(actions->lpVtbl->get_Count(actions, &count))) {
      for (long i = 1; i <= count && !matched; i++) {
        IAction *act = NULL;
        if (FAILED(actions->lpVtbl->get_Item(actions, i, &act)) || !act) continue;
        IExecAction *exec = NULL;
        if (SUCCEEDED(act->lpVtbl->QueryInterface(act, &IID_IExecAction, (void **)&exec)) && exec) {
          BSTR wd = NULL, path = NULL, args = NULL;
          if (SUCCEEDED(exec->lpVtbl->get_WorkingDirectory(exec, &wd)) && wd && wstr_mentions_dir(wd, data)) matched = 1;
          if (!matched && SUCCEEDED(exec->lpVtbl->get_Path(exec, &path)) && path && wstr_mentions_dir(path, data)) matched = 1;
          if (!matched && SUCCEEDED(exec->lpVtbl->get_Arguments(exec, &args)) && args && wstr_mentions_dir(args, data)) matched = 1;
          if (wd) SysFreeString(wd);
          if (path) SysFreeString(path);
          if (args) SysFreeString(args);
          exec->lpVtbl->Release(exec);
        }
        act->lpVtbl->Release(act);
      }
    }
    actions->lpVtbl->Release(actions);
  }
  def->lpVtbl->Release(def);
  return matched;
}

// whether the installer's task `task_name` is there AND targets `data` (the Task Scheduler's own word, asked on the
// window's thread)
static ITaskService *task_service;
static int local_task_for_data(const WCHAR *task_name, const WCHAR *data) {
  if (!task_name || !*task_name || !data || !*data) return 0;
  if (!task_service) {
    if (FAILED(CoCreateInstance(&CLSID_TaskScheduler, NULL, CLSCTX_INPROC_SERVER, &IID_ITaskService, (void **)&task_service)))
      return 0;
    VARIANT none;
    VariantInit(&none);
    if (FAILED(task_service->lpVtbl->Connect(task_service, none, none, none, none))) {
      task_service->lpVtbl->Release(task_service);
      task_service = NULL;
      return 0;
    }
  }
  ITaskFolder *root = NULL;
  IRegisteredTask *t = NULL;
  BSTR at = SysAllocString(L"\\"), name = SysAllocString(task_name);
  int there = 0;
  if (SUCCEEDED(task_service->lpVtbl->GetFolder(task_service, at, &root)) && root &&
      SUCCEEDED(root->lpVtbl->GetTask(root, name, &t)) && t) {
    there = task_targets_data(t, data);
  }
  if (t) t->lpVtbl->Release(t);
  if (root) root->lpVtbl->Release(root);
  SysFreeString(at);
  SysFreeString(name);
  return there;
}

static int safe_task_name(const char *s);
static jv local_json(const WCHAR *path);

static int local_dir_has_station(const WCHAR *data, const WCHAR *default_task) {
  DWORD attrs = GetFileAttributesW(data);
  if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_REPARSE_POINT)) return 1;
  WCHAR path[MAX_PATH * 2];
  _snwprintf(path, MAX_PATH * 2, L"%ls\\mesh\\cloud.json", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\app", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\uninstalled", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return 1;
  _snwprintf(path, MAX_PATH * 2, L"%ls\\windows.json", data);
  jv kept = local_json(path);
  const char *kt = jtext(&kept, "task");
  WCHAR task_buf[128] = L"";
  const WCHAR *check_task = default_task;
  if (safe_task_name(kt)) {
    MultiByteToWideChar(CP_UTF8, 0, kt, -1, task_buf, 128);
    task_buf[127] = 0;
    check_task = task_buf;
  }
  jv_free(&kept);
  return local_task_for_data(check_task, data);
}

static int safe_task_name(const char *s) {
  if (!s || !*s) return 0;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p < 0x20 || *p == '"' || *p == '&' || *p == '|' || *p == '<' || *p == '>' || *p == '^' || *p == '%' || *p == ';')
      return 0;
  }
  return 1;
}

// Resolves %USERPROFILE%\.<id> and the matching scheduled task name once per call.
static void local_resolve_target(WCHAR *data_out, size_t data_cap, WCHAR *task_out, size_t task_cap) {
  const WCHAR *home = _wgetenv(L"USERPROFILE");
  if (!home) home = L"";
  char cid[64], cname[64];
  station_env8(L"MBUI_STATION_ID", cid, sizeof cid);
  station_env8(L"MBUI_STATION_NAME", cname, sizeof cname);
  int own_present = 0, legacy_present = 0;
  if (strcmp(cid, "monoid") == 0) {
    WCHAR own_dir[MAX_PATH], legacy_dir[MAX_PATH], own_task[128];
    _snwprintf(own_dir, MAX_PATH, L"%ls\\.monoid", home);
    own_dir[MAX_PATH - 1] = 0;
    _snwprintf(own_task, 128, L"%ls station", station_env(L"MBUI_STATION_NAME", L"monoid"));
    own_task[127] = 0;
    own_present = local_dir_has_station(own_dir, own_task);
    if (!own_present) {
      _snwprintf(legacy_dir, MAX_PATH, L"%ls\\.stillfail", home);
      legacy_dir[MAX_PATH - 1] = 0;
      legacy_present = local_dir_has_station(legacy_dir, L"still.fail station");
    }
  }
  station_target t = station_home_resolve(cid, cname, NULL, own_present, legacy_present);
  WCHAR wid[64] = L"stillfail", wname[64] = L"still.fail";
  MultiByteToWideChar(CP_UTF8, 0, t.id, -1, wid, 64);
  MultiByteToWideChar(CP_UTF8, 0, t.product_name, -1, wname, 64);
  _snwprintf(data_out, data_cap, L"%ls\\.%ls", home, wid);
  data_out[data_cap - 1] = 0;
  _snwprintf(task_out, task_cap, L"%ls station", wname);
  task_out[task_cap - 1] = 0;
  WCHAR wjson[MAX_PATH * 2];
  _snwprintf(wjson, MAX_PATH * 2, L"%ls\\windows.json", data_out);
  jv kept = local_json(wjson);
  const char *kt = jtext(&kept, "task");
  if (safe_task_name(kt)) {
    MultiByteToWideChar(CP_UTF8, 0, kt, -1, task_out, (int)task_cap);
    task_out[task_cap - 1] = 0;
  }
  jv_free(&kept);
}

// a JSON file of the data's, read: its value (jv_free it), kind 0 where there is none
static jv local_json(const WCHAR *path) {
  jv v;
  memset(&v, 0, sizeof v);
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) return v;
  char b[16384];
  DWORD n = 0;
  BOOL ok = ReadFile(f, b, sizeof b - 1, &n, NULL);
  CloseHandle(f);
  if (!ok) return v;
  b[n] = 0;
  const char *p = b;
  // Windows PowerShell 5.1 writes windows.json with a UTF-8 BOM via `Set-Content -Encoding UTF8`.
  if (n >= 3 && (unsigned char)p[0] == 0xEF && (unsigned char)p[1] == 0xBB && (unsigned char)p[2] == 0xBF) p += 3;
  if (!jparse(&p, &v, 0)) {
    jv_free(&v);
    memset(&v, 0, sizeof v);
  }
  return v;
}

static int local_file_exists(const WCHAR *path) {
  if (!path || !*path) return 0;
  DWORD attrs = GetFileAttributesW(path);
  return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

// Whether Git Bash (sh.exe) is installed on this Windows machine, matching station/src/platform/windows.ts and
// cloud/src/install-windows.ts Test-GitBash.
static int local_has_git_bash(void) {
  const WCHAR *env_bash = _wgetenv(L"CLAUDE_CODE_GIT_BASH_PATH");
  if (local_file_exists(env_bash)) return 1;
  WCHAR git_path[MAX_PATH * 2];
  DWORD n = SearchPathW(NULL, L"git.exe", NULL, MAX_PATH * 2, git_path, NULL);
  if (n > 0 && n < MAX_PATH * 2) {
    WCHAR *p = wcsrchr(git_path, L'\\');
    if (p) {
      *p = 0;
      p = wcsrchr(git_path, L'\\');
      if (p) {
        *p = 0;
        WCHAR sh_path[MAX_PATH * 2];
        _snwprintf(sh_path, MAX_PATH * 2, L"%ls\\bin\\sh.exe", git_path);
        sh_path[MAX_PATH * 2 - 1] = 0;
        if (local_file_exists(sh_path)) return 1;
      }
    }
  }
  static const WCHAR *const roots[2] = {L"ProgramFiles", L"ProgramFiles(x86)"};
  WCHAR sh_path[MAX_PATH * 2];
  for (int i = 0; i < 2; i++) {
    const WCHAR *root = _wgetenv(roots[i]);
    if (!root || !*root) continue;
    _snwprintf(sh_path, MAX_PATH * 2, L"%ls\\Git\\bin\\sh.exe", root);
    sh_path[MAX_PATH * 2 - 1] = 0;
    if (local_file_exists(sh_path)) return 1;
  }
  const WCHAR *local_app = _wgetenv(L"LOCALAPPDATA");
  if (local_app && *local_app) {
    _snwprintf(sh_path, MAX_PATH * 2, L"%ls\\Programs\\Git\\bin\\sh.exe", local_app);
    sh_path[MAX_PATH * 2 - 1] = 0;
    if (local_file_exists(sh_path)) return 1;
  }
  return 0;
}

static int local_alive(double pid) {
  if (pid <= 0) return 0;
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
  if (!h) return GetLastError() == ERROR_ACCESS_DENIED;
  DWORD code = 0;
  int alive = GetExitCodeProcess(h, &code) && code == STILL_ACTIVE;
  CloseHandle(h);
  return alive;
}

// a number of a JSON object's ("pid"), -1 none
static double jnumber(const jv *o, const char *key) {
  const jv *v = jget(o, key);
  return v && v->kind == 'n' && v->s ? atof(v->s) : -1;
}

// (UTF-8 to JSON's string, put: json_put takes UTF-16)
static size_t json_put8(char *out, size_t o, size_t cap, const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  WCHAR *w = (WCHAR *)calloc((size_t)n + 1, sizeof(WCHAR));
  if (!w) return o;
  MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
  o = json_put(out, o, cap, w, (int)wcslen(w));
  free(w);
  return o;
}

// what `fmt` says, written at `*o` in `b` (`cap` bytes), `*o` left inside it: a snprintf cut at the end counts what it
// would have written, and an `*o` past `cap` would turn the next `cap - *o` into a huge unsigned size
static void said_put(char *b, size_t *o, size_t cap, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(b + *o, cap - *o, fmt, ap);
  va_end(ap);
  if (n > 0) *o += (size_t)n;
  if (*o >= cap) *o = cap - 1;
}

static void sf_station_said_utf8(invar_utf8_sink_fn reply, void *reply_ctx) {
  if (_wgetenv(L"MBUI_ISOLATED_STATION")) return;
  WCHAR data[MAX_PATH], task_name[128], path[MAX_PATH * 2];
  local_resolve_target(data, MAX_PATH, task_name, 128);
  int there = GetFileAttributesW(data) != INVALID_FILE_ATTRIBUTES;
  int task = local_task_for_data(task_name, data);
  AcquireSRWLockShared(&local_lock);
  int doing = local_doing[0] != 0, failed = local_failed != NULL;
  ReleaseSRWLockShared(&local_lock);
  // none here, and nothing being done or gone wrong about it: ""; one being installed is said before it is there
  if (!there && !task && !doing && !failed) return;
  size_t cap = 8192, o = 0;
  char *b = (char *)malloc(cap);
  if (!b) return;
  said_put(b, &o, cap, "{");
  if (there || task) {
    said_put(b, &o, cap, "\"data\":\"");
    o = json_put(b, o, cap - 8, data, (int)wcslen(data));
    said_put(b, &o, cap, "\",");
  }
  _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\station.json", data);
  jv run = local_json(path);
  int alive = local_alive(jnumber(&run, "pid"));
  said_put(b, &o, cap, "\"runner\":\"%s\"", !alive ? "none" : task ? "service" : "other");
  const char *version = alive ? jtext(&run, "version") : "";
  char build[32] = "";
  if (!*version && task) {
    _snwprintf(path, MAX_PATH * 2, L"%ls\\app\\BUILD", data);
    HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
    DWORD n = 0;
    char num[16] = "";
    if (f != INVALID_HANDLE_VALUE) ReadFile(f, num, sizeof num - 1, &n, NULL), CloseHandle(f);
    num[n] = 0;
    for (DWORD i = 0; i < n; i++)
      if (num[i] < '0' || num[i] > '9') num[i] = 0;
    if (num[0]) snprintf(build, sizeof build, "0.1.%s", num), version = build;
  }
  if (*version) {
    said_put(b, &o, cap, ",\"version\":\"");
    o = json_put8(b, o, cap - 8, version);
    said_put(b, &o, cap, "\"");
  }
  jv_free(&run);
  // a release of its own (<data>\app: the installer's); a station still.fail's desktop app ran from its own has none
  _snwprintf(path, MAX_PATH * 2, L"%ls\\app", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) said_put(b, &o, cap, ",\"installed\":true");
  if (task) {
    said_put(b, &o, cap, ",\"service\":{\"kind\":\"task\",\"name\":\"");
    o = json_put(b, o, cap - 8, task_name, (int)wcslen(task_name));
    said_put(b, &o, cap, "\"}");
  }
  // taken away here (stillfail uninstall, or 卸载本机 Station), its data kept: never brought back unasked
  _snwprintf(path, MAX_PATH * 2, L"%ls\\uninstalled", data);
  if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) said_put(b, &o, cap, ",\"uninstalled\":true");
  said_put(b, &o, cap, ",\"gitBash\":%s", local_has_git_bash() ? "true" : "false");
  _snwprintf(path, MAX_PATH * 2, L"%ls\\mesh\\cloud.json", data);
  jv cloud = local_json(path);
  const char *ws = jtext(&cloud, "workspace");
  if (*ws) {
    said_put(b, &o, cap, ",\"workspace\":{\"id\":\"");
    o = json_put8(b, o, cap - 8, ws);
    said_put(b, &o, cap, "\"");
    static const char *const keys[][2] = {{"workspace_name", "name"}, {"station", "station"}, {"name", "stationName"}};
    for (int i = 0; i < 3; i++) {
      const char *v = jtext(&cloud, keys[i][0]);
      if (!*v) continue;
      said_put(b, &o, cap, ",\"%s\":\"", keys[i][1]);
      o = json_put8(b, o, cap - 8, v);
      said_put(b, &o, cap, "\"");
    }
    const jv *removed = jget(&cloud, "removed_at");
    said_put(b, &o, cap, ",\"removed\":%s", removed && removed->kind != 'z' ? "true" : "false");
    // a machine that only runs tasks (enroll --rig): in that one workspace, never enrolled as a station beside it
    const jv *rig = jget(&cloud, "rig");
    said_put(b, &o, cap, "%s", rig && rig->kind == 'o' ? ",\"rig\":true}" : "}");
  }
  jv_free(&cloud);
  AcquireSRWLockShared(&local_lock);
  if (local_doing[0]) {
    said_put(b, &o, cap, ",\"doing\":\"%s\"", local_doing);
    if (local_said) {
      said_put(b, &o, cap, ",\"said\":\"");
      o = json_put(b, o, cap - 8, local_said, (int)wcslen(local_said));
      said_put(b, &o, cap, "\"");
    }
  }
  if (local_failed) {
    said_put(b, &o, cap, ",\"failed\":\"");
    o = json_put(b, o, cap - 8, local_failed, (int)wcslen(local_failed));
    said_put(b, &o, cap, "\"");
  }
  ReleaseSRWLockShared(&local_lock);
  said_put(b, &o, cap, "}");
  // (never past what was written: a snprintf cut at `cap` counts what it would have written)
  if (reply) reply(reply_ctx, b, o < cap ? o : cap - 1);
  free(b);
}

// `command` run with no window, what it says read as it comes (the installer's steps: its last line, local_said);
// NULL when it ended well, else what it said last (malloc'd)
static WCHAR *local_run(WCHAR *command, const WCHAR *channel, const WCHAR *data) {
  SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
  HANDLE r = NULL, w = NULL;
  if (!CreatePipe(&r, &w, &sa, 0)) return _wcsdup(L"pipe");
  SetHandleInformation(r, HANDLE_FLAG_INHERIT, 0);
  STARTUPINFOW si = {sizeof si};
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdOutput = w;
  si.hStdError = w;
  si.hStdInput = NULL;
  PROCESS_INFORMATION pi;
  // (the beta's channel for the installer: STILLFAIL_CHANNEL, in what it is started with)
  if (channel) SetEnvironmentVariableW(L"STILLFAIL_CHANNEL", channel);
  // (and this app's resolved station's data, named: never one a STILLFAIL_DATA the app was started with names, nor
  // still.fail's where this is another product's app; this process's own put back as it was once it started)
  WCHAR *before = NULL;
  DWORD had = GetEnvironmentVariableW(L"STILLFAIL_DATA", NULL, 0);
  if (had && (before = (WCHAR *)calloc(had, sizeof(WCHAR)))) GetEnvironmentVariableW(L"STILLFAIL_DATA", before, had);
  int named = data && *data && (!had || before);
  if (named) SetEnvironmentVariableW(L"STILLFAIL_DATA", data);
  BOOL started = CreateProcessW(NULL, command, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
  if (named) SetEnvironmentVariableW(L"STILLFAIL_DATA", before);
  free(before);
  if (channel) SetEnvironmentVariableW(L"STILLFAIL_CHANNEL", NULL);
  CloseHandle(w);
  if (!started) {
    CloseHandle(r);
    return _wcsdup(L"not started");
  }
  char buf[4096], line[1024];
  size_t ln = 0;
  WCHAR last[1024] = L"";
  DWORD n = 0;
  while (ReadFile(r, buf, sizeof buf, &n, NULL) && n > 0) {
    for (DWORD i = 0; i < n; i++) {
      char c = buf[i];
      if (c != '\r' && c != '\n' && ln + 1 < sizeof line) {
        line[ln++] = c;
        continue;
      }
      if (ln == 0) continue;
      line[ln] = 0;
      ln = 0;
      WCHAR said[1024];
      if (MultiByteToWideChar(CP_UTF8, 0, line, -1, said, 1024) <= 1) continue;
      lstrcpynW(last, said, 1024);
      AcquireSRWLockExclusive(&local_lock);
      local_set(&local_said, said);
      ReleaseSRWLockExclusive(&local_lock);
      station_changed();
    }
  }
  CloseHandle(r);
  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD code = 1;
  GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  fprintf(stdout, "win: %ls exited %lu\n", command, (unsigned long)code);
  fflush(stdout);
  if (code == 0) return NULL;
  if (last[0]) return _wcsdup(last);
  WCHAR why[32];
  _snwprintf(why, 32, L"exit %lu", (unsigned long)code);
  return _wcsdup(why);
}

typedef struct {
  char verb[16];
  WCHAR *command;  // what is run (NULL: the act needs none here)
  WCHAR *channel;
  WCHAR *data;
} local_job;

static DWORD WINAPI local_thread(void *arg) {
  local_job *j = (local_job *)arg;
  WCHAR *failed = j->command ? local_run(j->command, j->channel, j->data) : NULL;
  AcquireSRWLockExclusive(&local_lock);
  local_doing[0] = 0;
  local_set(&local_failed, failed);
  local_set(&local_said, NULL);
  ReleaseSRWLockExclusive(&local_lock);
  free(failed);
  free(j->command);
  free(j->channel);
  free(j->data);
  free(j);
  station_changed();
  return 0;
}

// `verb` begun with `command` on a thread of its own, unless something is being done already ("busy")
static void local_begin(const char *verb, WCHAR *command, const WCHAR *channel, const WCHAR *data) {
  AcquireSRWLockExclusive(&local_lock);
  if (local_doing[0]) {
    local_set(&local_failed, L"busy");
    ReleaseSRWLockExclusive(&local_lock);
    free(command);
    station_changed();
    return;
  }
  lstrcpynA(local_doing, verb, sizeof local_doing);
  local_set(&local_failed, NULL);
  local_set(&local_said, NULL);
  ReleaseSRWLockExclusive(&local_lock);
  local_job *j = (local_job *)calloc(1, sizeof *j);
  if (!j) return;
  lstrcpynA(j->verb, verb, sizeof j->verb);
  j->command = command;
  j->channel = channel ? _wcsdup(channel) : NULL;
  j->data = data ? _wcsdup(data) : NULL;
  HANDLE t = CreateThread(NULL, 0, local_thread, j, 0, NULL);
  if (t) CloseHandle(t);
  else local_thread(j);
  station_changed();
}

static void sf_station_act_utf8(const char *arg, size_t arg_len) {
  if (_wgetenv(L"MBUI_ISOLATED_STATION")) return;
  // (borrowed and not NUL-terminated: converted by its length into wide words of this file's own)
  if (arg_len > (size_t)INT_MAX) return;
  int n = arg && arg_len ? MultiByteToWideChar(CP_UTF8, 0, arg, (int)arg_len, NULL, 0) : 0;
  WCHAR *a = (WCHAR *)calloc((size_t)n + 1, sizeof(WCHAR));
  if (!a) return;
  if (n > 0) MultiByteToWideChar(CP_UTF8, 0, arg, (int)arg_len, a, n);
  WCHAR data[MAX_PATH], task_name[128], path[MAX_PATH * 2];
  local_resolve_target(data, MAX_PATH, task_name, 128);
  // `install {…}`, `update {…}`: the station's installer, install.ps1 of the cloud (`origin`), a token or none (with it
  // the workspace lock's hash, if any), the channel the app is on
  if (!wcsncmp(a, L"install ", 8) || !wcsncmp(a, L"update ", 7)) {
    int install = a[0] == L'i';
    const WCHAR *json = a + (install ? 8 : 7);
    int u = WideCharToMultiByte(CP_UTF8, 0, json, -1, NULL, 0, NULL, NULL);
    char *j8 = (char *)malloc((size_t)u + 1);
    if (j8) WideCharToMultiByte(CP_UTF8, 0, json, -1, j8, u, NULL, NULL);
    // (what it is handed: station_install.h, held by its test)
    station_ask ask;
    int ok = j8 && station_ask_read(j8, &ask);
    free(j8);
    char *c8 = ok ? station_ps_command(&ask) : NULL;
    WCHAR *command = NULL;
    if (c8) {
      int w = MultiByteToWideChar(CP_UTF8, 0, c8, -1, NULL, 0);
      command = (WCHAR *)calloc((size_t)w + 1, sizeof(WCHAR));
      if (command) MultiByteToWideChar(CP_UTF8, 0, c8, -1, command, w);
      free(c8);
    }
    if (command) {
      local_begin(install ? "install" : "update", command, ask.beta ? L"beta" : NULL, data);
    } else {
      AcquireSRWLockExclusive(&local_lock);
      local_set(&local_failed, L"origin");
      ReleaseSRWLockExclusive(&local_lock);
    }
    if (ok) station_ask_free(&ask);
    free(a);
    return;
  }
  if (!wcscmp(a, L"log") || !wcscmp(a, L"folder")) {
    if (!wcscmp(a, L"log")) _snwprintf(path, MAX_PATH * 2, L"%ls\\stillfail.log", data);
    else lstrcpynW(path, data, MAX_PATH * 2);
    // Internal trusted local path entry: uses the background STA launch worker without widening mb_host_open_url.
    mb_win_launch_url(path);
    free(a);
    return;
  }
  if (!wcscmp(a, L"uninstall")) {
    // bin/stillfail.ps1's uninstall, carried by the app (station_uninstall.h): a release from before has none, and one
    // removed by hand none at all; done with no release there too
    int u = WideCharToMultiByte(CP_UTF8, 0, data, -1, NULL, 0, NULL, NULL);
    char *d8 = (char *)malloc((size_t)u + 1);
    if (d8) WideCharToMultiByte(CP_UTF8, 0, data, -1, d8, u, NULL, NULL);
    char *c8 = d8 ? station_uninstall_command(d8) : NULL;
    free(d8);
    WCHAR *command = NULL;
    if (c8) {
      int w = MultiByteToWideChar(CP_UTF8, 0, c8, -1, NULL, 0);
      command = (WCHAR *)calloc((size_t)w + 1, sizeof(WCHAR));
      if (command) MultiByteToWideChar(CP_UTF8, 0, c8, -1, command, w);
      free(c8);
    }
    if (command) local_begin("uninstall", command, NULL, data);
    free(a);
    return;
  }
  int start = !wcscmp(a, L"start"), stop = !wcscmp(a, L"stop"), restart = !wcscmp(a, L"restart");
  if (!start && !stop && !restart) {
    free(a);
    return;
  }
  WCHAR *command = NULL;
  if (local_task_for_data(task_name, data)) {
    // for good: stopped, the task is disabled (not run at the next sign-in) and ended, one not running stopped already;
    // started or restarted, it is enabled again and the station no longer said taken away (schtasks's own, cmd only to
    // put them in a row)
    if (!stop) {
      _snwprintf(path, MAX_PATH * 2, L"%ls\\uninstalled", data);
      DeleteFileW(path);
    }
    command = (WCHAR *)calloc(512, sizeof(WCHAR));
    const WCHAR *t = task_name;
    if (command) {
      if (stop)
        _snwprintf(command, 512,
                   L"cmd.exe /c schtasks.exe /Change /TN \"%ls\" /Disable && (schtasks.exe /End /TN \"%ls\" >nul 2>&1 & exit 0)", t, t);
      else if (start)
        _snwprintf(command, 512, L"cmd.exe /c schtasks.exe /Change /TN \"%ls\" /Enable >nul & schtasks.exe /Run /TN \"%ls\"", t, t);
      else
        _snwprintf(command, 512,
                   L"cmd.exe /c schtasks.exe /Change /TN \"%ls\" /Enable >nul & schtasks.exe /End /TN \"%ls\" >nul 2>&1 & schtasks.exe /Run /TN \"%ls\"",
                   t, t, t);
    }
  } else {
    _snwprintf(path, MAX_PATH * 2, L"%ls\\run\\station.json", data);
    jv run = local_json(path);
    double pid = jnumber(&run, "pid");
    jv_free(&run);
    // started by hand: only stopped from here, it has nothing to start it again
    if (stop && local_alive(pid)) {
      command = (WCHAR *)calloc(64, sizeof(WCHAR));
      if (command) _snwprintf(command, 64, L"taskkill.exe /PID %lu /T /F", (unsigned long)pid);
    } else {
      AcquireSRWLockExclusive(&local_lock);
      local_set(&local_failed, local_alive(pid) ? L"byHand" : L"noService");
      ReleaseSRWLockExclusive(&local_lock);
      station_changed();
      free(a);
      return;
    }
  }
  char verb[16];
  WideCharToMultiByte(CP_UTF8, 0, a, -1, verb, sizeof verb, NULL, NULL);
  if (command) local_begin(verb, command, NULL, data);
  free(a);
}

void stillfail_host_station_win_init(void) { sf_app_calls_use(); }
