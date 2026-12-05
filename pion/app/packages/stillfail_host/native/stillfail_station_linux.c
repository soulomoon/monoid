// This machine's station on Linux for pure-Pion `stillfail_host`: the app's own native call (`local_station`,
// `local_station_act`), handed to `invar/packages/host` as pure UTF-8 (`station_calls_utf8.h`). A 1:1 port of
// `apps/mbui/src/host/linux_station.c` (same states, files, systemctl acts and installer), answering through the
// UTF-8 reply sink instead of MoonBit's UTF-16 strings. Change both together until `apps/mbui` is deleted.
//
// Its data (~/.stillfail), whether it runs (run/station.json's pid alive) and by what (the systemd user service the
// installer made, stillfail-station.service: cloud/src/install.ts; or a process started by hand), its release, whether
// the installer put one there (<data>/app), the workspace its data is in (mesh/cloud.json); what is being done to it
// and what went wrong last. "" where there is neither data nor a service. Its acts, on a thread of their own: start,
// stop, restart (the service's, systemctl --user; one started by hand only stopped), the log or the folder opened (the
// desktop's own app for them), and the station's installer (install.sh in sh, as the person would run it: with a token
// a workspace joined, without one the station here brought up to date and run as the service).
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <glib/gstdio.h>
#include <gtk/gtk.h>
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
#include "station_home.h"        // monoid fallback to legacy ~/.stillfail
#include "station_install.h"     // what the installer is handed
#include "station_calls_utf8.h"  // the UTF-8 calls handed to the host

// What it says changed (a step of the installer, an act done): a message posted on the app's channel for it, which
// builds the next frame whole (@ui.on_message's), as a frame asked for did when this was the host's.
static void station_changed(void) { mb_post("local_station", "{}", 2, NULL, 0); }

// `s` escaped for a JSON string, appended to `out` (linux_life.h's)
static void json_put(GString *out, const char *s) {
  for (const char *c = s; *c; c++) {
    unsigned char u = (unsigned char)*c;
    if (u == '"' || u == '\\') g_string_append_printf(out, "\\%c", u);
    else if (u < 0x20) g_string_append_printf(out, "\\u%04x", u);
    else g_string_append_c(out, (char)u);
  }
}

// (another product's app, its station's own: MBUI_STATION_ID's directory and service, cloud/src/install.ts's names;
// when a monoid app has no ~/.monoid station yet but legacy ~/.stillfail is present, fall back to managing ~/.stillfail
// together with stillfail-station.service and the stillfail CLI link.)
static char *local_data_of(const char *id) {
  char *dir = g_strconcat(".", id, NULL);
  char *path = g_build_filename(g_get_home_dir(), dir, NULL);
  g_free(dir);
  return path;
}

// whether the installer's service `unit_name` is there (its unit, where systemd looks for a user's)
static int local_service_of(const char *unit_name) {
  char *unit = g_build_filename(g_get_user_config_dir(), "systemd", "user", unit_name, NULL);
  int there = g_file_test(unit, G_FILE_TEST_EXISTS);
  g_free(unit);
  return there;
}

static int local_dir_has_station(const char *data, const char *unit_name) {
  if (g_file_test(data, G_FILE_TEST_IS_SYMLINK)) return 1;
  char *cloud = g_build_filename(data, "mesh", "cloud.json", NULL);
  int has_cloud = g_file_test(cloud, G_FILE_TEST_EXISTS);
  g_free(cloud);
  if (has_cloud) return 1;
  char *app = g_build_filename(data, "app", NULL);
  int has_app = g_file_test(app, G_FILE_TEST_IS_DIR);
  g_free(app);
  if (has_app) return 1;
  char *gone = g_build_filename(data, "uninstalled", NULL);
  int has_gone = g_file_test(gone, G_FILE_TEST_EXISTS);
  g_free(gone);
  if (has_gone) return 1;
  return local_service_of(unit_name);
}

static station_target local_target(void) {
  const char *cid = getenv("MBUI_STATION_ID");
  if (cid && strcmp(cid, "monoid") == 0) {
    char *own_dir = local_data_of("monoid");
    int own_present = local_dir_has_station(own_dir, "monoid-station.service");
    g_free(own_dir);
    int legacy_present = 0;
    if (!own_present) {
      char *legacy_dir = local_data_of("stillfail");
      legacy_present = local_dir_has_station(legacy_dir, "stillfail-station.service");
      g_free(legacy_dir);
    }
    return station_home_resolve(cid, NULL, NULL, own_present, legacy_present);
  }
  return station_home_resolve(cid, NULL, NULL, 0, 0);
}

static GMutex local_lock;
static char local_doing[16];  // what is being done ("": nothing), under local_lock
static char *local_failed;    // what went wrong last (NULL: nothing), under local_lock
static char *local_said;      // the last the installer said, under local_lock
static int local_percent = -1; // how far a move's copy is (its "NN%" lines), -1 not said, under local_lock

static void local_set(char **at, const char *s) {
  g_free(*at);
  *at = g_strdup(s);
}

// a JSON file of the data's, read: its value (jv_free it), kind 0 where there is none
static jv local_json(const char *data, const char *name) {
  jv v = {0};
  char *path = g_build_filename(data, name, NULL), *text = NULL;
  if (g_file_get_contents(path, &text, NULL, NULL)) {
    const char *p = text;
    if (!jparse(&p, &v, 0)) jv_free(&v), memset(&v, 0, sizeof v);
  }
  g_free(text);
  g_free(path);
  return v;
}

// alive: there and not ended (a process ended but not yet waited for by its parent, a zombie, is not)
static int local_alive(double pid) {
  if (pid <= 0 || !(kill((pid_t)pid, 0) == 0 || errno == EPERM)) return 0;
  char path[64], s[512];
  snprintf(path, sizeof path, "/proc/%d/stat", (int)pid);
  FILE *f = fopen(path, "r");
  if (!f) return 1;
  size_t n = fread(s, 1, sizeof s - 1, f);
  fclose(f);
  s[n] = 0;
  // (its state just after its name's last ")": a name may hold blanks and brackets)
  const char *p = strrchr(s, ')');
  return !(p && p[1] && (p[2] == 'Z' || p[2] == 'X'));
}

// `"key":"value"` (and a comma before it)
static void local_field(GString *o, const char *key, const char *value) {
  g_string_append_printf(o, ",\"%s\":\"", key);
  json_put(o, value);
  g_string_append_c(o, '"');
}

// Whether its release's command moves its data (bin/stillfail's `move`, a release from before has none).
static int local_moves(const char *data) {
  char *path = g_build_filename(data, "app", "bin", "stillfail", NULL), *text = NULL;
  int moves = g_file_get_contents(path, &text, NULL, NULL) && strstr(text, "stillfail move <folder>");
  g_free(text);
  g_free(path);
  return moves;
}

static void sf_station_said_utf8(invar_utf8_sink_fn reply, void *reply_ctx) {
  if (getenv("MBUI_ISOLATED_STATION")) return;
  station_target t = local_target();
  char *data = local_data_of(t.id);
  // where its data is when it was moved (bin/stillfail's move: ~/.stillfail a link to it), NULL where not a link; its
  // link there while what it names is not (a disk not connected)
  char *moved = g_file_test(data, G_FILE_TEST_IS_SYMLINK) ? g_file_read_link(data, NULL) : NULL;
  int there = g_file_test(data, G_FILE_TEST_IS_DIR) || moved, service = local_service_of(t.linux_unit);
  g_mutex_lock(&local_lock);
  int busy = local_doing[0] || local_failed;
  g_mutex_unlock(&local_lock);
  // none here, and nothing being done or gone wrong about it: ""; one being installed is said before it is there
  if (!there && !service && !busy) {
    g_free(data);
    g_free(moved);
    return;
  }
  GString *o = g_string_new("{");
  jv run = local_json(data, "run/station.json");
  int alive = local_alive(jnum(&run, "pid", -1));
  g_string_append_printf(o, "\"runner\":\"%s\"", !alive ? "none" : service ? "service" : "other");
  if (there || service) local_field(o, "data", data);
  if (moved) {
    local_field(o, "at", moved);
    if (!g_file_test(data, G_FILE_TEST_IS_DIR)) g_string_append(o, ",\"away\":true");
  }
  g_free(moved);
  if (local_moves(data)) g_string_append(o, ",\"moves\":true");
  const char *version = alive ? jtext(&run, "version") : "";
  char *build = NULL;
  if (!*version && service) {
    char *path = g_build_filename(data, "app", "BUILD", NULL), *text = NULL;
    if (g_file_get_contents(path, &text, NULL, NULL) && g_ascii_isdigit(g_strstrip(text)[0]))
      build = g_strdup_printf("0.1.%d", atoi(text)), version = build;
    g_free(text);
    g_free(path);
  }
  if (*version) local_field(o, "version", version);
  g_free(build);
  jv_free(&run);
  char *app = g_build_filename(data, "app", NULL);
  if (g_file_test(app, G_FILE_TEST_IS_DIR)) g_string_append(o, ",\"installed\":true");
  g_free(app);
  // taken away here (stillfail uninstall, or 卸载本机 Station), its data kept: never brought back unasked
  char *gone = g_build_filename(data, "uninstalled", NULL);
  if (g_file_test(gone, G_FILE_TEST_EXISTS)) g_string_append(o, ",\"uninstalled\":true");
  g_free(gone);
  if (service) g_string_append_printf(o, ",\"service\":{\"kind\":\"systemd\",\"name\":\"%s\"}", t.linux_unit);
  jv cloud = local_json(data, "mesh/cloud.json");
  const char *ws = jtext(&cloud, "workspace");
  if (*ws) {
    g_string_append(o, ",\"workspace\":{\"id\":\"");
    json_put(o, ws);
    g_string_append_c(o, '"');
    static const char *const keys[][2] = {{"workspace_name", "name"}, {"station", "station"}, {"name", "stationName"}};
    for (int i = 0; i < 3; i++)
      if (*jtext(&cloud, keys[i][0])) local_field(o, keys[i][1], jtext(&cloud, keys[i][0]));
    const jv *removed = jget(&cloud, "removed_at");
    g_string_append_printf(o, ",\"removed\":%s", removed && removed->kind != 'z' ? "true" : "false");
    // a machine that only runs tasks (enroll --rig): in that one workspace, never enrolled as a station beside it
    const jv *rig = jget(&cloud, "rig");
    g_string_append(o, rig && rig->kind == 'o' ? ",\"rig\":true}" : "}");
  }
  jv_free(&cloud);
  g_mutex_lock(&local_lock);
  if (local_doing[0]) {
    g_string_append_printf(o, ",\"doing\":\"%s\"", local_doing);
    if (local_said) local_field(o, "said", local_said);
    if (local_percent >= 0) g_string_append_printf(o, ",\"percent\":%d", local_percent);
  }
  if (local_failed) local_field(o, "failed", local_failed);
  g_mutex_unlock(&local_lock);
  g_string_append_c(o, '}');
  if (reply) reply(reply_ctx, o->str, o->len);
  g_string_free(o, TRUE);
  g_free(data);
}

typedef struct {
  char **argv;
  char *channel;  // the installer's release channel (STILLFAIL_CHANNEL), NULL none
  char *data;     // resolved STILLFAIL_DATA for this job
  int move;       // bin/stillfail's move: its "NN%" lines how far (local_percent), its other lines not shown, how it
                  // ended its exit ("move.<n>", 2 to 8: bin/stillfail says each; else "move:" and its last line)
  pid_t wait_pid; // a process argv stops (kill): waited for to end before the job is done, 0 none
} local_job;

// `argv` run, what it says read as it comes (the installer's steps: its last line, local_said); NULL when it ended well,
// else what it said last (g_free it)
static char *local_run(local_job *j) {
  GSubprocessLauncher *l = g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_MERGE);
  if (j->channel) g_subprocess_launcher_setenv(l, "STILLFAIL_CHANNEL", j->channel, TRUE);
  // (this app's resolved station's data, named for the installer and bin/stillfail: never one a STILLFAIL_DATA the app
  // was started with names, nor still.fail's where this is another product's app)
  if (j->data) g_subprocess_launcher_setenv(l, "STILLFAIL_DATA", j->data, TRUE);
  // (the process to stop held before it is signalled, so its end is told however soon it comes: the kernel wakes a
  // pidfd as the process ends; kill only sends the signal)
  int pfd = -1;
#ifdef SYS_pidfd_open
  if (j->wait_pid > 0) pfd = (int)syscall(SYS_pidfd_open, j->wait_pid, 0);
#endif
  GError *e = NULL;
  GSubprocess *p = g_subprocess_launcher_spawnv(l, (const char *const *)j->argv, &e);
  g_object_unref(l);
  if (!p) {
    if (pfd >= 0) close(pfd);
    char *why = g_strdup(e ? e->message : "not started");
    g_clear_error(&e);
    return why;
  }
  GDataInputStream *in = g_data_input_stream_new(g_subprocess_get_stdout_pipe(p));
  char *line, *last = NULL;
  while ((line = g_data_input_stream_read_line_utf8(in, NULL, NULL, NULL))) {
    g_strstrip(line);
    if (!*line) {
      g_free(line);
      continue;
    }
    g_free(last);
    last = g_strdup(line);
    size_t n = strlen(line);
    g_mutex_lock(&local_lock);
    if (!j->move) local_set(&local_said, line);
    else if (n >= 2 && n <= 4 && line[n - 1] == '%' && g_ascii_isdigit(line[0])) local_percent = atoi(line);
    g_mutex_unlock(&local_lock);
    g_free(line);
    station_changed();
  }
  g_object_unref(in);
  g_subprocess_wait(p, NULL, NULL);
  int ok = g_subprocess_get_successful(p);
  int code = g_subprocess_get_if_exited(p) ? g_subprocess_get_exit_status(p) : -1;
  g_object_unref(p);
  if (pfd >= 0) {
    // timeout: a process that takes the signal and does not end is reported as it is, still running
    if (ok) {
      struct pollfd f = {pfd, POLLIN, 0};
      poll(&f, 1, 5000);
    }
    close(pfd);
  }
  fprintf(stdout, "linux: %s exited %d\n", j->argv[0], code);
  fflush(stdout);
  if (ok) {
    g_free(last);
    return NULL;
  }
  if (j->move) {
    char *why = code >= 2 && code <= 8 ? g_strdup_printf("move.%d", code) : g_strdup_printf("move:%s", last ? last : "");
    g_free(last);
    return why;
  }
  return last ? last : g_strdup_printf("exit %d", code);
}

static gpointer local_thread(gpointer arg) {
  local_job *j = arg;
  char *failed = local_run(j);
  g_mutex_lock(&local_lock);
  local_doing[0] = 0;
  local_set(&local_failed, failed);
  local_set(&local_said, NULL);
  local_percent = -1;
  g_mutex_unlock(&local_lock);
  g_free(failed);
  g_strfreev(j->argv);
  g_free(j->channel);
  g_free(j->data);
  g_free(j);
  station_changed();
  return NULL;
}

// `verb` begun with `argv` (taken) on a thread of its own, unless something is being done already ("busy")
static void local_begin_job(const char *verb, char **argv, const char *channel, const char *data, int move, pid_t wait_pid) {
  g_mutex_lock(&local_lock);
  if (local_doing[0]) {
    local_set(&local_failed, "busy");
    g_mutex_unlock(&local_lock);
    g_strfreev(argv);
    station_changed();
    return;
  }
  g_strlcpy(local_doing, verb, sizeof local_doing);
  local_set(&local_failed, NULL);
  local_set(&local_said, NULL);
  g_mutex_unlock(&local_lock);
  local_job *j = g_new0(local_job, 1);
  j->argv = argv;
  j->channel = g_strdup(channel);
  j->data = g_strdup(data);
  j->move = move;
  j->wait_pid = wait_pid;
  g_thread_unref(g_thread_new("station", local_thread, j));
  station_changed();
}

static void local_begin(const char *verb, char **argv, const char *channel, const char *data) { local_begin_job(verb, argv, channel, data, 0, 0); }

// 更改存储位置's folder chosen (the system's dialog): its data moved there by its release's own command
static void local_move_picked(GObject *dialog, GAsyncResult *r, gpointer data) {
  GFile *f = gtk_file_dialog_select_folder_finish(GTK_FILE_DIALOG(dialog), r, NULL);
  char *folder = f ? g_file_get_path(f) : NULL;
  if (folder) {
    char **argv = g_new0(char *, 5);
    argv[0] = g_strdup("sh"), argv[1] = g_build_filename(data, "app", "bin", "stillfail", NULL);
    argv[2] = g_strdup("move"), argv[3] = folder;
    local_begin_job("move", argv, NULL, data, 1, 0);
  }
  if (f) g_object_unref(f);
  g_object_unref(dialog);
  g_free(data);
}

static void local_fail(const char *why) {
  g_mutex_lock(&local_lock);
  local_set(&local_failed, why);
  g_mutex_unlock(&local_lock);
  station_changed();
}

// 卸载本机 Station, in sh: $1 the data, $2 the unit, $3 its file, $4 the command's link, $5 the product (its WSL
// keeper's name), as bin/stillfail's uninstall does it there; done with no data there too (a unit left of a station
// removed by hand), nothing then said taken away
static const char *local_uninstall_sh =
    "if [ -f \"$3\" ]; then systemctl --user disable --now \"$2\" 2>/dev/null || true; rm -f \"$3\"; fi\n"
    "rescue_unit=\"${2%-station.service}-rescue.service\"\n"
    "rescue_file=\"${3%/*}/$rescue_unit\"\n"
    "if [ -f \"$rescue_file\" ]; then systemctl --user disable --now \"$rescue_unit\" 2>/dev/null || true; rm -f \"$rescue_file\"; fi\n"
    "systemctl --user daemon-reload 2>/dev/null || true\n"
    "if [ -n \"${WSL_DISTRO_NAME:-}\" ] && command -v wslpath >/dev/null 2>&1 && command -v cmd.exe >/dev/null 2>&1; then\n"
    "  appdata=$(cd / && cmd.exe /c \"echo %APPDATA%\" 2>/dev/null | tr -d '\\r')\n"
    "  case \"$appdata\" in ?:\\\\*) rm -f \"$(wslpath -u \"$appdata\")/Microsoft/Windows/Start Menu/Programs/Startup/$5-station-$WSL_DISTRO_NAME.vbs\" ;; esac\n"
    "fi\n"
    "for pid in $(cat \"$1/stillfail.pid\" 2>/dev/null || :; sed -n 's/.*\"pid\":[ ]*\\([0-9][0-9]*\\).*/\\1/p' \"$1/run/station.json\" 2>/dev/null); do\n"
    "  [ \"$pid\" -gt 1 ] 2>/dev/null && ps -o args= -p \"$pid\" 2>/dev/null | grep -qF -- \"$1\" && kill \"$pid\" 2>/dev/null || continue\n"
    "  for _ in 1 2 3 4 5; do case \"$(ps -o stat= -p \"$pid\" 2>/dev/null | tr -d ' ')\" in \"\"|Z*) break ;; esac; sleep 1; done\n"
    "done\n"
    "if [ -L \"$4\" ]; then case \"$(readlink \"$4\")\" in \"$1/app/\"*) rm -f \"$4\" ;; esac; fi\n"
    "rm -rf \"$1/app\" \"$1/app.old\" \"$1/app.failed\" \"$1/app.before-replace\" \"$1/node\" \"$1/helper\" \"$1/run\" \"$1/stillfail.pid\" || exit 1\n"
    "[ ! -d \"$1\" ] || : > \"$1/uninstalled\"\n";

static void sf_station_act_utf8(const char *arg, size_t arg_len) {
  if (getenv("MBUI_ISOLATED_STATION")) return;
  station_target t = local_target();
  // (borrowed and not NUL-terminated: copied by its length into a string of this file's own)
  char *a = g_strndup(arg ? arg : "", arg ? arg_len : 0), *data = local_data_of(t.id);
  // `install {…}`, `update {…}`: the station's installer, install.sh of the cloud (`origin`), a token or none (with it
  // the workspace lock's hash, if any), the channel the app is on
  int install = g_str_has_prefix(a, "install "), update = g_str_has_prefix(a, "update ");
  if (install || update) {
    // (what it is handed: station_install.h, held by its test)
    station_ask ask;
    if (station_ask_read(a + (install ? 8 : 7), &ask)) {
      char *script = station_sh_script(&ask);
      char **argv = g_new0(char *, 4);
      argv[0] = g_strdup("sh"), argv[1] = g_strdup("-c"), argv[2] = g_strdup(script ? script : "exit 1");
      free(script);
      local_begin(install ? "install" : "update", argv, ask.beta ? "beta" : NULL, data);
      station_ask_free(&ask);
    } else {
      local_fail("origin");
    }
  } else if (!strcmp(a, "log") || !strcmp(a, "folder")) {
    // (the desktop's own app for it: its text editor, its file manager)
    char *path = !strcmp(a, "log") ? g_build_filename(data, "stillfail.log", NULL) : g_strdup(data);
    GFile *f = g_file_new_for_path(path);
    GtkFileLauncher *l = gtk_file_launcher_new(f);
    gtk_file_launcher_launch(l, NULL, NULL, NULL, NULL);
    g_object_unref(l);
    g_object_unref(f);
    g_free(path);
  } else if (!strcmp(a, "move")) {
    // 更改存储位置 (asked first on its page): a folder chosen, then its data moved there (local_move_picked)
    GtkFileDialog *d = gtk_file_dialog_new();
    gtk_file_dialog_set_modal(d, FALSE);
    gtk_file_dialog_select_folder(d, NULL, NULL, local_move_picked, g_strdup(data));
  } else if (!strcmp(a, "uninstall")) {
    // its service, what runs of it, its command's link and its release taken away, its data kept (bin/stillfail's
    // uninstall, the same): by sh with the paths as its arguments, never in its words; done with no release there too
    char *unit = g_build_filename(g_get_user_config_dir(), "systemd", "user", t.linux_unit, NULL);
    char *link = g_build_filename(g_get_home_dir(), ".local", "bin", t.id, NULL);
    char **argv = g_new0(char *, 10);
    argv[0] = g_strdup("sh"), argv[1] = g_strdup("-c"), argv[2] = g_strdup(local_uninstall_sh), argv[3] = g_strdup("sh");
    argv[4] = g_strdup(data), argv[5] = g_strdup(t.linux_unit), argv[6] = unit, argv[7] = link;
    argv[8] = g_strdup(t.id);
    local_begin(a, argv, NULL, data);
  } else if (!strcmp(a, "start") || !strcmp(a, "stop") || !strcmp(a, "restart")) {
    if (local_service_of(t.linux_unit)) {
      // for good: stopped, it is disabled (no start at the next login); started, enabled again and no longer said
      // taken away
      if (strcmp(a, "stop")) {
        char *gone = g_build_filename(data, "uninstalled", NULL);
        g_unlink(gone);
        g_free(gone);
      }
      char **argv = g_new0(char *, 7);
      argv[0] = g_strdup("sh"), argv[1] = g_strdup("-c");
      argv[2] = g_strdup(!strcmp(a, "stop") ? "systemctl --user disable --now \"$1\""
                         : !strcmp(a, "start") ? "systemctl --user enable --now \"$1\""
                                               : "systemctl --user enable \"$1\" && systemctl --user restart \"$1\"");
      argv[3] = g_strdup("sh"), argv[4] = g_strdup(t.linux_unit);
      local_begin(a, argv, NULL, data);
    } else {
      jv run = local_json(data, "run/station.json");
      double pid = jnum(&run, "pid", -1);
      jv_free(&run);
      // started by hand: only stopped from here, it has nothing to start it again
      if (!strcmp(a, "stop") && local_alive(pid)) {
        char **argv = g_new0(char *, 3);
        argv[0] = g_strdup("kill"), argv[1] = g_strdup_printf("%d", (int)pid);
        local_begin_job(a, argv, NULL, data, 0, (pid_t)pid);
      } else {
        local_fail(local_alive(pid) ? "byHand" : "noService");
      }
    }
  }
  g_free(data);
  g_free(a);
}

void stillfail_host_station_linux_init(void) { sf_app_calls_use(); }
