#ifndef PION_STATION_CARRY_FS_H
#define PION_STATION_CARRY_FS_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// Cross-platform C11 filesystem shim matching `station/mb/src/replica/carry.c`.
int32_t sfc_open(const char *path, int32_t append);
int32_t sfc_mkdir_excl(const char *path);
int32_t sfc_open_excl(const char *path, int32_t mode);
int32_t sfc_write(int32_t fd, const uint8_t *data, int64_t byte_len);
int32_t sfc_fsync(int32_t fd);
int32_t sfc_close(int32_t fd);
int32_t sfc_utimes(const char *path, double secs);
int32_t sfc_nlink(const char *path);
int32_t sfc_link(const char *from, const char *to);
int32_t sfc_denied(const char *path, int32_t dir);
int32_t sfc_missing(const char *path, int32_t follow);
int32_t sfc_dir_missing(const char *path);
int32_t sfc_dir_readable(const char *path);
int32_t sfc_is_file(const char *path);
int32_t sfc_file_stamp(const char *path, uint8_t *out_buf, int32_t cap);
int32_t sfc_file_fnv64(const char *path, uint64_t *out_hash);
int32_t sfc_publish_excl(const char *from, const char *to);
// `lstat` as the shell's `fs.lstat` says it: 1 file, 2 dir, 3 link, 4 other; `out` takes the size, the whole `st_mode`
// and the mtime in ms (`sec * 1e3 + nsec / 1e6`). When it does not stat: 0 when nothing is there (`ENOENT`, `ENOTDIR`),
// -1 when that cannot be told (`EACCES` on a directory above it, an I/O error). -2 where the shell must answer (Windows).
int32_t sfc_lstat(const char *path, double *out);
// A directory's entries as the shell's `fs.readdir` with `types` says them, unsorted: a buffer (free with `sfc_free`)
// of `*out_len` bytes holding, for each, its kind ('f' file, 'd' dir, 'l' link, 'o' other), name and a NUL. NULL with
// `*out_len` -1 when it cannot be read (the shell says null), -2 where the shell must answer (Windows, a name not UTF-8).
uint8_t *sfc_listing(const char *path, int64_t *out_len);
void sfc_free(void *p);

#ifdef __cplusplus
}
#endif

#endif // PION_STATION_CARRY_FS_H
