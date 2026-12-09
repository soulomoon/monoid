// Where a key of a data directory's `<data>/secure` is kept in the Secret Service, read the same by both Linux cores:
// the Pion core's core_secure_posix.c and the TypeScript core's host, client/hermes-host/linux_core.c (which includes
// this file), so a directory one of them kept a key in is read by the other (the person going back from the Pion
// build to the Hermes one keeps the device's signing key). Plain C on POSIX's headers; no libsecret.
//
// A key's `.kr` marker beside its file says it: "dir\n" (core_secure_posix.c's) the value under
// fail.still.mbui.core.dir {dir, key, user}, `dir` the data directory's real path (`core_secure_dir_slot`); empty
// (linux_core.c's) under fail.still.mbui.core {key, user}, the items every directory linux_core.c ran on shares, its
// own only in its default directory (`core_secure_default_dir`). Anything else (a cut or spoilt marker) is not read.
#ifndef STILLFAIL_CORE_SECURE_SLOT_H
#define STILLFAIL_CORE_SECURE_SLOT_H

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { CORE_SECURE_MARK_NONE, CORE_SECURE_MARK_DIR, CORE_SECURE_MARK_LEGACY, CORE_SECURE_MARK_ERR };

// The marker at `kr_path`: none, "dir\n", empty, or not read (anything else, a cut or spoilt one too: `errno` EINVAL).
static inline int core_secure_marker(const char *kr_path) {
  int fd = open(kr_path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return errno == ENOENT ? CORE_SECURE_MARK_NONE : CORE_SECURE_MARK_ERR;
  char b[5];
  ssize_t n;
  do n = read(fd, b, sizeof b);
  while (n < 0 && errno == EINTR);
  int e = errno;
  close(fd);
  if (n == 0) return CORE_SECURE_MARK_LEGACY;
  if (n == 4 && !memcmp(b, "dir\n", 4)) return CORE_SECURE_MARK_DIR;
  errno = n < 0 ? e : EINVAL;
  return CORE_SECURE_MARK_ERR;
}

// `p`'s real path (malloc'd), else `p` as it is.
static inline char *core_secure_real_or_same(const char *p) {
  char *r = realpath(p, NULL);
  if (r) return r;
  r = strdup(p);
  if (!r) abort();
  return r;
}

// The `dir` attribute of a key of `secure` (`<data>/secure`): the data directory's real path (malloc'd).
static inline char *core_secure_dir_slot(const char *secure) {
  size_t n = strlen(secure);
  char *data = strdup(secure);
  if (!data) abort();
  if (n > 7 && !strcmp(data + n - 7, "/secure")) data[n - 7] = 0;
  char *slot = core_secure_real_or_same(data);
  free(data);
  return slot;
}

// Whether `slot` (a `core_secure_dir_slot`) is linux_core.c's default directory, `$HOME/.local/share/fail.still.mbui/core`
// by real path, where the shared items are its own (only `$HOME`'s: two sessions with other XDG_DATA_HOMEs on one
// keyring never share an item).
static inline int core_secure_default_dir(const char *slot) {
  const char *home = getenv("HOME");
  char def[4096];
  if (!home || !*home || snprintf(def, sizeof def, "%s/.local/share/fail.still.mbui/core", home) >= (int)sizeof def) return 0;
  char *d = core_secure_real_or_same(def);
  int same = !strcmp(d, slot);
  free(d);
  return same;
}

// Where linux_core.c reads, writes and clears a key whose marker is `kr_path`: under `*slot` (malloc'd, the data
// directory's) where the marker is "dir\n" (core_secure_posix.c kept it there, and took the plain file away), else the
// shared items it has always kept (`*slot` NULL: no marker, or its own empty one). 0, or -1 where the marker is not
// read (never taken as none).
static inline int core_secure_hermes_slot(const char *secure, const char *kr_path, char **slot) {
  *slot = NULL;
  int mark = core_secure_marker(kr_path);
  if (mark == CORE_SECURE_MARK_ERR) return -1;
  if (mark == CORE_SECURE_MARK_DIR) *slot = core_secure_dir_slot(secure);
  return 0;
}

// A key of linux_core.c's cleared where it is kept: `clear(slot, ctx)` once, `slot` the data directory's for a
// "dir\n"-marked key (the Pion build kept it there), else NULL (the shared items, linux_core.c's own), never both: a
// directory's delete never takes the shared `lock-signer` another directory's app keeps. `clear`'s answer, or -1 where
// the marker is not read (nothing cleared).
typedef int (*core_secure_clear_fn)(const char *slot, void *ctx);
static inline int core_secure_hermes_clear(const char *secure, const char *kr_path, core_secure_clear_fn clear, void *ctx) {
  char *slot = NULL;
  if (core_secure_hermes_slot(secure, kr_path, &slot) < 0) return -1;
  int r = clear(slot, ctx);
  free(slot);
  return r;
}

#endif
