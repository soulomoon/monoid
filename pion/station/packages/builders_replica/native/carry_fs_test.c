// Unit tests for `carry_fs.c` (plain -Wall -Wextra -Werror, -DNDEBUG, ASan+UBSan, TSan).
// Verifies sfc_open/sfc_write/sfc_close (trunc + append + binary NUL + empty),
// sfc_utimes (sub-second precision), sfc_nlink, sfc_link (0/2 error codes),
// sfc_denied vs sfc_missing (follow=0/1, dangling symlink), sfc_dir_missing, sfc_dir_readable, sfc_lstat, sfc_listing.

#if !defined(_WIN32) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L
#endif
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif

#include "carry_fs.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define REQUIRE(cond)                                                          \
    do {                                                                       \
        if (!(cond)) {                                                         \
            fprintf(stderr, "carry_fs_test FAIL at %s:%d: %s\n", __FILE__,     \
                    __LINE__, #cond);                                          \
            exit(1);                                                           \
        }                                                                      \
    } while (0)

#ifndef _WIN32
#include <errno.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
    char tmpl[] = "/tmp/sfc_fs_test_XXXXXX";
    char *root = mkdtemp(tmpl);
    REQUIRE(root != NULL);

    char p_file[512];
    char p_link[512];
    char p_dangling[512];
    char p_sub[512];
    char p_missing[512];
    char p_noaccess_file[512];
    char p_noaccess_dir[512];

    snprintf(p_file, sizeof(p_file), "%s/data.bin", root);
    snprintf(p_link, sizeof(p_link), "%s/data.link", root);
    snprintf(p_dangling, sizeof(p_dangling), "%s/dangling", root);
    snprintf(p_sub, sizeof(p_sub), "%s/sub", root);
    snprintf(p_missing, sizeof(p_missing), "%s/missing", root);
    snprintf(p_noaccess_file, sizeof(p_noaccess_file), "%s/secret.txt", root);
    snprintf(p_noaccess_dir, sizeof(p_noaccess_dir), "%s/secret_dir", root);

    // 1. sfc_open / sfc_write / sfc_close: binary NUL, append, truncate, empty write.
    const uint8_t part1[] = {'A', 0x00, 'B', '\n'};
    const uint8_t part2[] = {'C', 'D'};
    int32_t fd = sfc_open(p_file, 0);
    REQUIRE(fd >= 0);
    REQUIRE(sfc_write(fd, part1, (int64_t)sizeof(part1)) == 0);
    REQUIRE(sfc_write(fd, NULL, 0) == 0);
    REQUIRE(sfc_write(fd, NULL, 4) == -1);
    REQUIRE(sfc_write(fd, part1, -1) == -1);
    REQUIRE(sfc_close(fd) == 0);

    fd = sfc_open(p_file, 1);
    REQUIRE(fd >= 0);
    REQUIRE(sfc_write(fd, part2, (int64_t)sizeof(part2)) == 0);
    REQUIRE(sfc_close(fd) == 0);

    FILE *f = fopen(p_file, "rb");
    REQUIRE(f != NULL);
    uint8_t buf[16] = {0};
    size_t got = fread(buf, 1, sizeof(buf), f);
    REQUIRE(fclose(f) == 0);
    REQUIRE(got == 6);
    REQUIRE(buf[0] == 'A' && buf[1] == 0x00 && buf[2] == 'B' && buf[3] == '\n' && buf[4] == 'C' && buf[5] == 'D');

    // Truncate overwrites.
    fd = sfc_open(p_file, 0);
    REQUIRE(fd >= 0);
    REQUIRE(sfc_write(fd, part2, (int64_t)sizeof(part2)) == 0);
    REQUIRE(sfc_close(fd) == 0);
    struct stat st;
    REQUIRE(lstat(p_file, &st) == 0);
    REQUIRE(st.st_size == 2);

    // 2. sfc_utimes: sub-second precision (both seconds and nanoseconds).
    REQUIRE(sfc_utimes(p_file, 1700000123.456) == 0);
    REQUIRE(lstat(p_file, &st) == 0);
    REQUIRE((int64_t)st.st_mtime == 1700000123LL);
#if defined(__APPLE__)
    long nsec = st.st_mtimespec.tv_nsec;
#else
    long nsec = st.st_mtim.tv_nsec;
#endif
    REQUIRE(nsec >= 455000000L && nsec <= 457000000L);
    REQUIRE(sfc_utimes(p_missing, 1700000000.0) == -1);

    // 3. sfc_nlink and sfc_link (0 on success, 1 on EPERM/EXDEV fallback, 2 on EEXIST and ENOENT).
    REQUIRE(sfc_nlink(p_file) == 1);
    REQUIRE(sfc_nlink(p_missing) == -1);
    REQUIRE(sfc_link(p_file, p_link) == 0);
    REQUIRE(sfc_nlink(p_file) == 2);
    REQUIRE(sfc_nlink(p_link) == 2);
    REQUIRE(sfc_link(p_file, p_link) == 2); // EEXIST must return 2 (never 1)
    REQUIRE(sfc_link(p_missing, p_link) == 2); // ENOENT must return 2

    // 4. sfc_missing (follow=0 vs follow=1 on dangling symlink).
    REQUIRE(symlink(p_missing, p_dangling) == 0);
    REQUIRE(sfc_missing(p_file, 0) == 0);
    REQUIRE(sfc_missing(p_file, 1) == 0);
    REQUIRE(sfc_missing(p_missing, 0) == 1);
    REQUIRE(sfc_missing(p_missing, 1) == 1);
    REQUIRE(sfc_missing(p_dangling, 0) == 0); // link itself exists
    REQUIRE(sfc_missing(p_dangling, 1) == 1); // target is missing

    // 5. sfc_dir_missing, sfc_dir_readable, and deterministic sfc_link == 1 (EPERM on directory hardlink).
    REQUIRE(mkdir(p_sub, 0755) == 0);
    char p_dir_link[512];
    snprintf(p_dir_link, sizeof(p_dir_link), "%s/sub_hardlink", root);
    REQUIRE(sfc_link(p_sub, p_dir_link) == 1); // EPERM on directory hardlink -> fallback-to-copy (1)
    REQUIRE(sfc_dir_missing(p_sub) == 0);
    REQUIRE(sfc_dir_missing(p_missing) == 1);
    REQUIRE(sfc_dir_missing(p_file) == 1); // regular file is ENOTDIR -> missing as dir
    REQUIRE(sfc_dir_readable(p_sub) == 1);
    REQUIRE(sfc_dir_readable(p_missing) == 1);
    REQUIRE(sfc_dir_readable(p_file) == 1);

    // 6. sfc_denied vs sfc_missing on chmod 0000 (skip if running as root).
    fd = sfc_open(p_noaccess_file, 0);
    REQUIRE(fd >= 0);
    REQUIRE(sfc_write(fd, part2, 2) == 0);
    REQUIRE(sfc_close(fd) == 0);
    REQUIRE(mkdir(p_noaccess_dir, 0755) == 0);

    if (geteuid() != 0) {
        REQUIRE(chmod(p_noaccess_file, 0000) == 0);
        REQUIRE(chmod(p_noaccess_dir, 0000) == 0);
        REQUIRE(sfc_denied(p_noaccess_file, 0) == 1);
        REQUIRE(sfc_denied(p_missing, 0) == 0);
        REQUIRE(sfc_denied(p_noaccess_dir, 1) == 1);
        REQUIRE(sfc_denied(p_missing, 1) == 0);
        REQUIRE(sfc_missing(p_noaccess_file, 0) == 0);
        REQUIRE(sfc_dir_missing(p_noaccess_dir) == 0);
        REQUIRE(sfc_dir_readable(p_noaccess_dir) == 0);
        REQUIRE(chmod(p_noaccess_file, 0644) == 0);
        REQUIRE(chmod(p_noaccess_dir, 0755) == 0);
    }

    // 7. sfc_is_file (regular file, symlink to file, dir, symlink to dir, dangling, missing, NULL).
    char p_file_sym[512];
    char p_dir_sym[512];
    snprintf(p_file_sym, sizeof(p_file_sym), "%s/sym_to_file", root);
    snprintf(p_dir_sym, sizeof(p_dir_sym), "%s/sym_to_dir", root);
    REQUIRE(symlink(p_file, p_file_sym) == 0);
    REQUIRE(symlink(p_sub, p_dir_sym) == 0);
    REQUIRE(sfc_is_file(p_file) == 1);
    REQUIRE(sfc_is_file(p_file_sym) == 1);
    REQUIRE(sfc_is_file(p_sub) == 0);
    REQUIRE(sfc_is_file(p_dir_sym) == 0);
    REQUIRE(sfc_is_file(p_dangling) == 0);
    REQUIRE(sfc_is_file(p_missing) == 0);
    REQUIRE(sfc_is_file(NULL) == 0);
    REQUIRE(unlink(p_file_sym) == 0);
    REQUIRE(unlink(p_dir_sym) == 0);

    // 8. sfc_file_stamp & sfc_file_fnv64 (racy-git stamp, 50ms window, FNV-1a vectors, chmod 000, atomic replace).
    {
        uint8_t stamp1[256] = {0};
        uint8_t stamp2[256] = {0};
        uint64_t h = 0;
        REQUIRE(sfc_file_stamp(p_missing, stamp1, (int32_t)sizeof(stamp1)) == 0);
        REQUIRE(sfc_file_stamp(p_sub, stamp1, (int32_t)sizeof(stamp1)) == -1);
        REQUIRE(sfc_file_stamp(NULL, stamp1, (int32_t)sizeof(stamp1)) == -1);
        REQUIRE(sfc_file_stamp(p_file, NULL, 256) == -1);
        REQUIRE(sfc_file_stamp(p_file, stamp1, 4) == -1);

        char p_fnv[512];
        snprintf(p_fnv, sizeof(p_fnv), "%s/fnv.txt", root);
        fd = sfc_open(p_fnv, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_close(fd) == 0);
        REQUIRE(sfc_file_fnv64(p_fnv, &h) == 0);
        REQUIRE(h == 14695981039346656037ULL);

        const uint8_t foobar[] = {'f', 'o', 'o', 'b', 'a', 'r'};
        fd = sfc_open(p_fnv, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_write(fd, foobar, 6) == 0);
        REQUIRE(sfc_close(fd) == 0);
        REQUIRE(sfc_file_fnv64(p_fnv, &h) == 0);
        REQUIRE(h == 0x85944171f73967e8ULL);
        REQUIRE(sfc_file_fnv64(p_missing, &h) == -1);
        REQUIRE(sfc_file_fnv64(NULL, &h) == -1);
        REQUIRE(sfc_file_fnv64(p_fnv, NULL) == -1);

        int32_t rc1 = sfc_file_stamp(p_fnv, stamp1, (int32_t)sizeof(stamp1));
        REQUIRE(rc1 == 1 || rc1 == 2);
        REQUIRE(strlen((const char *)stamp1) > 10);

        // Atomic replace with equal-length content and preserved mtime must change stamp (ino/ctime).
        char p_fnv_tmp[512];
        snprintf(p_fnv_tmp, sizeof(p_fnv_tmp), "%s/fnv.tmp", root);
        const uint8_t foobaz[] = {'f', 'o', 'o', 'b', 'a', 'z'};
        fd = sfc_open(p_fnv_tmp, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_write(fd, foobaz, 6) == 0);
        REQUIRE(sfc_close(fd) == 0);
        REQUIRE(rename(p_fnv_tmp, p_fnv) == 0);
        int32_t rc2 = sfc_file_stamp(p_fnv, stamp2, (int32_t)sizeof(stamp2));
        REQUIRE(rc2 == 1 || rc2 == 2);
        REQUIRE(strcmp((const char *)stamp1, (const char *)stamp2) != 0);

        if (geteuid() != 0) {
            REQUIRE(chmod(p_fnv, 0000) == 0);
            REQUIRE(sfc_file_stamp(p_fnv, stamp1, (int32_t)sizeof(stamp1)) == -1);
            REQUIRE(sfc_file_fnv64(p_fnv, &h) == -1);
            REQUIRE(chmod(p_fnv, 0644) == 0);
        }
        REQUIRE(unlink(p_fnv) == 0);
    }

    // 8b. Security hardening: O_NOFOLLOW & O_NONBLOCK + fstat(S_ISREG) on sfc_open, sfc_denied, sfc_file_fnv64.
    {
        char p_ext[512];
        char p_sym_open[512];
        char p_sym_fnv[512];
        char p_fifo[512];
        snprintf(p_ext, sizeof(p_ext), "%s/ext_secret.txt", root);
        snprintf(p_sym_open, sizeof(p_sym_open), "%s/sym_open", root);
        snprintf(p_sym_fnv, sizeof(p_sym_fnv), "%s/sym_fnv", root);
        snprintf(p_fifo, sizeof(p_fifo), "%s/test.fifo", root);

        const uint8_t secret[] = {'S', 'E', 'C', 'R', 'E', 'T'};
        fd = sfc_open(p_ext, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_write(fd, secret, (int64_t)sizeof(secret)) == 0);
        REQUIRE(sfc_close(fd) == 0);

        // sfc_open must refuse to follow a symlink (O_NOFOLLOW) and must leave target untouched.
        REQUIRE(symlink(p_ext, p_sym_open) == 0);
        REQUIRE(sfc_open(p_sym_open, 0) == -1);
        REQUIRE(sfc_open(p_sym_open, 1) == -1);
        FILE *ef = fopen(p_ext, "rb");
        REQUIRE(ef != NULL);
        uint8_t ebuf[16] = {0};
        size_t egot = fread(ebuf, 1, sizeof(ebuf), ef);
        REQUIRE(fclose(ef) == 0);
        REQUIRE(egot == sizeof(secret) && memcmp(ebuf, secret, sizeof(secret)) == 0);

        // sfc_file_fnv64 must refuse symlinks (O_NOFOLLOW) and non-regular files (FIFO without blocking).
        REQUIRE(symlink(p_ext, p_sym_fnv) == 0);
        uint64_t h = 0;
        REQUIRE(sfc_file_fnv64(p_sym_fnv, &h) == -1);
        // sfc_open must refuse FIFO without blocking and reject existing file on append=2 (O_EXCL).
        REQUIRE(mkfifo(p_fifo, 0600) == 0);
        REQUIRE(sfc_open(p_fifo, 0) == -1);
        REQUIRE(sfc_open(p_fifo, 1) == -1);
        REQUIRE(sfc_open(p_ext, 2) == -1);
        REQUIRE(sfc_file_fnv64(p_fifo, &h) == -1);
        // sfc_denied must not block on FIFO and must not follow symlink to chmod 0000 file.
        REQUIRE(sfc_denied(p_fifo, 0) == 0);
        if (geteuid() != 0) {
            REQUIRE(chmod(p_ext, 0000) == 0);
            REQUIRE(sfc_denied(p_sym_fnv, 0) == 0);
            REQUIRE(chmod(p_ext, 0644) == 0);
        }

        // sfc_publish_excl must refuse to overwrite an existing destination (returns 1) and publish when absent (returns 0).
        char p_pub_src[512];
        char p_pub_dst[512];
        snprintf(p_pub_src, sizeof(p_pub_src), "%s/pub_src.tmp", root);
        snprintf(p_pub_dst, sizeof(p_pub_dst), "%s/pub_dst.txt", root);
        fd = sfc_open(p_pub_src, 0);
        REQUIRE(fd >= 0);
        REQUIRE(sfc_write(fd, secret, (int64_t)sizeof(secret)) == 0);
        REQUIRE(sfc_close(fd) == 0);
        REQUIRE(sfc_publish_excl(p_pub_src, p_ext) == 1);
        REQUIRE(sfc_publish_excl(p_pub_src, p_pub_dst) == 0);
        REQUIRE(unlink(p_pub_dst) == 0);

        REQUIRE(unlink(p_fifo) == 0);
        REQUIRE(unlink(p_sym_fnv) == 0);
        REQUIRE(unlink(p_sym_open) == 0);
        REQUIRE(unlink(p_ext) == 0);
    }

    // 9. NULL safety & sfc_open_excl / sfc_fsync.
    REQUIRE(sfc_open(NULL, 0) == -1);
    REQUIRE(sfc_open_excl(NULL, 0600) == -1);
    REQUIRE(sfc_open_excl(p_file, 0600) == -1);
    char p_excl[512];
    snprintf(p_excl, sizeof(p_excl), "%s/excl.bin", root);
    int efd = sfc_open_excl(p_excl, 0600);
    REQUIRE(efd >= 0);
    REQUIRE(sfc_write(efd, (const uint8_t *)"ok", 2) == 0);
    REQUIRE(sfc_fsync(efd) == 0);
    REQUIRE(sfc_close(efd) == 0);
    REQUIRE(sfc_open_excl(p_excl, 0600) == -1);
    unlink(p_excl);

    // 10. sfc_mkdir_excl: creates 0700 dir, fails on existing file/dir without destroying existing entry.
    REQUIRE(sfc_mkdir_excl(NULL) == -1);
    REQUIRE(sfc_mkdir_excl(p_file) == -1);
    REQUIRE(lstat(p_file, &st) == 0 && S_ISREG(st.st_mode));
    char p_stage[512];
    snprintf(p_stage, sizeof(p_stage), "%s/stage-0700", root);
    REQUIRE(sfc_mkdir_excl(p_stage) == 0);
    REQUIRE(lstat(p_stage, &st) == 0 && S_ISDIR(st.st_mode));
    REQUIRE((st.st_mode & 0777) == 0700);
    REQUIRE(sfc_mkdir_excl(p_stage) == -1);
    REQUIRE(lstat(p_stage, &st) == 0 && S_ISDIR(st.st_mode));
    rmdir(p_stage);
    REQUIRE(sfc_utimes(NULL, 0.0) == -1);
    REQUIRE(sfc_nlink(NULL) == -1);
    REQUIRE(sfc_link(NULL, p_link) == 2);
    REQUIRE(sfc_denied(NULL, 0) == 0);
    REQUIRE(sfc_missing(NULL, 0) == 0);
    REQUIRE(sfc_dir_missing(NULL) == 0);
    REQUIRE(sfc_dir_readable(NULL) == 0);

    // 11. sfc_lstat: kinds, size, whole mode and mtime in ms as the shell's fs.lstat says them.
    {
        double out[3];
        REQUIRE(sfc_lstat(NULL, out) == 0);
        REQUIRE(sfc_lstat(p_missing, out) == 0);
        REQUIRE(sfc_lstat(p_file, out) == 1);
        struct stat fst;
        REQUIRE(lstat(p_file, &fst) == 0);
        REQUIRE(out[0] == (double)fst.st_size);
        REQUIRE(out[1] == (double)(uint32_t)fst.st_mode);
#ifdef __APPLE__
        REQUIRE(out[2] == (double)fst.st_mtimespec.tv_sec * 1e3 + (double)fst.st_mtimespec.tv_nsec / 1e6);
#else
        REQUIRE(out[2] == (double)fst.st_mtim.tv_sec * 1e3 + (double)fst.st_mtim.tv_nsec / 1e6);
#endif
        REQUIRE(sfc_lstat(p_link, out) == 1); // a hard link
        REQUIRE(sfc_lstat(p_dangling, out) == 3);
        REQUIRE(sfc_lstat(p_sub, out) == 2);
        // Nothing there (0) apart from not known (-1): a file under a file is not there, one under a directory that
        // may be read but not searched (0444) cannot be told.
        char p_under_file[600];
        snprintf(p_under_file, sizeof(p_under_file), "%s/x", p_file);
        REQUIRE(sfc_lstat(p_under_file, out) == 0);
        char p_locked[512];
        char p_locked_file[600];
        snprintf(p_locked, sizeof(p_locked), "%s/locked", root);
        snprintf(p_locked_file, sizeof(p_locked_file), "%s/c", p_locked);
        REQUIRE(mkdir(p_locked, 0755) == 0);
        int32_t lfd = sfc_open(p_locked_file, 0);
        REQUIRE(lfd >= 0);
        REQUIRE(sfc_close(lfd) == 0);
        REQUIRE(chmod(p_locked, 0444) == 0);
        if (geteuid() != 0) {
            REQUIRE(sfc_lstat(p_locked_file, out) == -1);
            REQUIRE(sfc_missing(p_locked_file, 0) == 0);
        }
        REQUIRE(chmod(p_locked, 0755) == 0);
        REQUIRE(sfc_lstat(p_locked_file, out) == 1);
        REQUIRE(unlink(p_locked_file) == 0);
        REQUIRE(rmdir(p_locked) == 0);
    }

    // 12. sfc_listing: every entry once with its kind (links not followed), none of "." and "..", NULL for no dir.
    {
        int64_t n = 0;
        REQUIRE(sfc_listing(p_missing, &n) == NULL && n == -1);
        REQUIRE(sfc_listing(p_file, &n) == NULL && n == -1);
        REQUIRE(sfc_listing(NULL, &n) == NULL && n == -1);
        uint8_t *buf = sfc_listing(root, &n);
        REQUIRE(buf != NULL && n > 0);
        int seen_file = 0, seen_link = 0, seen_dangling = 0, seen_sub = 0, entries = 0;
        int64_t i = 0;
        while (i < n) {
            char kind = (char)buf[i];
            const char *name = (const char *)buf + i + 1;
            REQUIRE(strcmp(name, ".") != 0 && strcmp(name, "..") != 0);
            if (strcmp(name, "data.bin") == 0) seen_file += kind == 'f';
            if (strcmp(name, "data.link") == 0) seen_link += kind == 'f';
            if (strcmp(name, "dangling") == 0) seen_dangling += kind == 'l';
            if (strcmp(name, "sub") == 0) seen_sub += kind == 'd';
            entries++;
            i += 1 + (int64_t)strlen(name) + 1;
        }
        REQUIRE(i == n);
        REQUIRE(seen_file == 1 && seen_link == 1 && seen_dangling == 1 && seen_sub == 1 && entries >= 4);
        sfc_free(buf);
        char p_bad[512];
        snprintf(p_bad, sizeof(p_bad), "%s/sub/bad\xff", root);
        errno = 0;
        int32_t bfd = sfc_open(p_bad, 0);
        if (bfd < 0 && errno == EILSEQ) {
            // A file system that refuses names not UTF-8 (APFS) cannot hold one to list.
            printf("carry_fs_test: names not UTF-8 refused here, sfc_listing's fallback not checked\n");
        } else {
            REQUIRE(bfd >= 0 && sfc_close(bfd) == 0);
            REQUIRE(sfc_listing(p_sub, &n) == NULL && n == -2);
            REQUIRE(unlink(p_bad) == 0);
        }
        buf = sfc_listing(p_sub, &n);
        REQUIRE(buf != NULL && n == 0);
        sfc_free(buf);
    }

    // Cleanup.
    REQUIRE(unlink(p_file) == 0);
    REQUIRE(unlink(p_link) == 0);
    REQUIRE(unlink(p_dangling) == 0);
    REQUIRE(unlink(p_noaccess_file) == 0);
    REQUIRE(rmdir(p_sub) == 0);
    REQUIRE(rmdir(p_noaccess_dir) == 0);
    REQUIRE(rmdir(root) == 0);

    printf("carry_fs_test OK\n");
    return 0;
}
#else
int main(void) {
    printf("carry_fs_test skipped on _WIN32\n");
    return 0;
}
#endif
