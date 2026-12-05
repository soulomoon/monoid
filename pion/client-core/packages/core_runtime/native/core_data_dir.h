// The core's data directory on Linux and other POSIX desktops, where `apps/mbui/src/host/linux_core.c`
// `mb_core_data_dir` keeps the TypeScript core's: `$MBUI_CORE_DATA` when set, else
// `<user data dir>/fail.still.mbui/core`, the user data dir being glib's `g_get_user_data_dir()` (`$XDG_DATA_HOME` when
// set, else `<home>/.local/share`, home `$HOME` when set, else the account's own). So the pure-Pion core opens the
// accounts, databases and `secure.*` items (`core_secure_posix.c`'s shared `fail.still.mbui.core` items, which only
// this default directory holds) the app kept, and a switch between the two cores carries everything over in place.
// Header-only so a host (`pion/app`'s `stillfail_host_glue.c`) and this directory's tests share one definition.
#ifndef PION_CORE_DATA_DIR_H
#define PION_CORE_DATA_DIR_H

#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

// The directory the core keeps its files in, written to `out` (`size` bytes): 0, or -1 where no home is known or the
// path does not fit (`out` then holds the fallback under /tmp, or "" where even that does not fit). Reads only the
// environment and the account database. A relative `$XDG_DATA_HOME` is ignored, as the XDG spec and glib ignore it.
static inline int pion_core_posix_data_dir(char *out, size_t size) {
  static const char fallback[] = "/tmp/fail.still.mbui/core";
  if (!out || size == 0) return -1;
  const char *env = getenv("MBUI_CORE_DATA");
  const char *xdg = getenv("XDG_DATA_HOME");
  int n = -1;
  if (env && *env) {
    n = snprintf(out, size, "%s", env);
  } else if (xdg && xdg[0] == '/') {
    n = snprintf(out, size, "%s/fail.still.mbui/core", xdg);
  } else {
    const char *home = getenv("HOME");
    if (!home || !*home) {
      const struct passwd *pw = getpwuid(getuid());
      home = pw ? pw->pw_dir : NULL;
    }
    if (home && *home) n = snprintf(out, size, "%s/.local/share/fail.still.mbui/core", home);
  }
  if (n >= 0 && (size_t)n < size) return 0;
  if (sizeof fallback <= size) {
    snprintf(out, size, "%s", fallback);
  } else {
    out[0] = '\0';
  }
  return -1;
}

#endif
