// Where the Pion core keeps its files on Windows (`STILLFAIL_CORE=pion`): the place `client/hermes-host/win_core.c`
// `mb_core_data_dir` keeps the TypeScript core's, so a switch between the two cores carries everything over in place
// and `core_secure_win.c` finds the desktop app's sealed keys beside it:
//   - `$MBUI_CORE_DATA` (the process's own environment, as `_wgetenv` reads it), else
//   - built in still.fail's desktop app's place (`MBUI_OWN=1` in the app's own environment: `scripts/win.sh`'s stable,
//     beta, monoid and monoid-beta), that app's userData's `core` (`%APPDATA%\<its name>\core`: still.fail,
//     youdid.wtf, monoid, monoid.zone), else
//   - `%LOCALAPPDATA%\<the app's id>\core`, the id `fail.still.mbui` where it has none (the preview's).
// Each part is the system's or the app's, in UTF-8, read by the caller (`stillfail_host_glue.c`); a part it could not
// read is NULL. Pure C on no system header, so `stillfail_host_win_dir_test.c` checks it on every platform.
#ifndef STILLFAIL_HOST_WIN_DIR_H
#define STILLFAIL_HOST_WIN_DIR_H

#include <stddef.h>
#include <stdio.h>
#include <string.h>

typedef struct {
  const char *core_data; // $MBUI_CORE_DATA
  const char *own;       // the app's MBUI_OWN
  const char *app_name;  // the app's name (MBUI_APP_NAME)
  const char *app_id;    // the app's id (MBUI_APP_ID)
  const char *roaming;   // FOLDERID_RoamingAppData (%APPDATA%)
  const char *local;     // FOLDERID_LocalAppData (%LOCALAPPDATA%)
} sf_win_dir_parts;

// The directory, written to `out` (`size` bytes): 0, or -1 where there is none (no local folder where one is needed)
// or it does not fit, `out` then "" (never a cut path, which would put the person's files elsewhere).
static inline int sf_win_core_dir(const sf_win_dir_parts *p, char *out, size_t size) {
  if (!out || size == 0) return -1;
  out[0] = '\0';
  if (!p) return -1;
  int n = -1;
  if (p->core_data && *p->core_data) {
    n = snprintf(out, size, "%s", p->core_data);
  } else if (p->own && strcmp(p->own, "1") == 0 && p->app_name && *p->app_name && p->roaming && *p->roaming) {
    n = snprintf(out, size, "%s\\%s\\core", p->roaming, p->app_name);
  } else if (p->local && *p->local) {
    const char *id = p->app_id && *p->app_id ? p->app_id : "fail.still.mbui";
    n = snprintf(out, size, "%s\\%s\\core", p->local, id);
  }
  if (n < 0 || (size_t)n >= size) {
    out[0] = '\0';
    return -1;
  }
  return 0;
}

#endif
