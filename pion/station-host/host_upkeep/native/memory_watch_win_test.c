/* memory_watch.c's watch on Windows (ReadDirectoryChangesW on one completion port, told through a socket pair), under a
   directory named outside the system's code page. Built and run on Windows (pipeline.yml's ui-windows), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -Wall -Wextra -o memory_watch_win_test.exe memory_watch_win_test.c -lws2_32 -ladvapi32 */
#include "../../host_runtime/native/sock_fin.c"
#include "memory_watch.c"

#include <stdio.h>

/* (std/proc's, which host_tree_kill calls: none started here) */
int32_t pion_proc_signal_tree(void *h, int32_t force, char *err_buf, int32_t err_cap) {
    (void)h; (void)force; (void)err_buf; (void)err_cap;
    return 0;
}

static int failed = 0;

static void expect(int ok, const char *what) {
    printf("%s %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) failed = 1;
}

static char *utf8(const wchar_t *w) {
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    char *s = (char *)malloc((size_t)n);
    WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
    return s;
}

/* The poller's end readable (a change told, or the watch ended) within a deadline, as the reactor waits on it. */
static int readable(int fd, int deadline_ms) {
    WSAPOLLFD p;
    p.fd = (SOCKET)(uintptr_t)(unsigned)fd;
    p.events = POLLRDNORM;
    p.revents = 0;
    return WSAPoll(&p, 1, deadline_ms) == 1;
}

static int make_file(const wchar_t *path, const char *text) {
    HANDLE h = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return 0;
    DWORD n = 0;
    BOOL ok = WriteFile(h, text, (DWORD)strlen(text), &n, NULL);
    CloseHandle(h);
    return ok;
}

/* One change made, then told: readable, drained to something, then quiet again. */
static void told(int fd, int made, const char *what) {
    char line[160];
    snprintf(line, sizeof line, "%s: made", what);
    expect(made, line);
    snprintf(line, sizeof line, "%s: told", what);
    expect(readable(fd, 5000) && hu_memory_clear(fd) > 0, line);
}

int main(void) {
    wchar_t base[MAX_PATH], root[MAX_PATH], sub[MAX_PATH], file[MAX_PATH], moved[MAX_PATH], gone[MAX_PATH];
    GetTempPathW(MAX_PATH, base);
    swprintf(root, MAX_PATH, L"%ls\\\x5f20\x4e09-memory-watch-%lu", base, (unsigned long)GetCurrentProcessId());
    swprintf(sub, MAX_PATH, L"%ls\\skills", root);
    swprintf(file, MAX_PATH, L"%ls\\MEMORY.md", root);
    swprintf(moved, MAX_PATH, L"%ls\\MEMORY.old", root);
    swprintf(gone, MAX_PATH, L"%ls\\gone", root);
    expect(CreateDirectoryW(root, NULL) != 0, "a directory named in Chinese made");
    char *root8 = utf8(root);

    int fd = hu_memory_watch(root8);
    expect(fd >= 0, "a watch made on it by its UTF-8 path");
    expect(hu_memory_clear(fd) == 0, "nothing told before anything changed");
    told(fd, make_file(file, "a\n"), "MEMORY.md written");
    told(fd, make_file(file, "b\n"), "MEMORY.md written again");
    told(fd, CreateDirectoryW(sub, NULL) != 0, "a skill's directory made");
    told(fd, MoveFileW(file, moved) != 0, "a file renamed");
    told(fd, DeleteFileW(moved) != 0, "a file removed");
    expect(hu_memory_clear(fd) == 0, "quiet again");

    /* A directory watched is still removed (its handle shares delete) and told by its parent's watch, which the refollow
       answers by letting its watch go. Windows ends the removed one's read too (libuv's EPERM): its handle let go at
       once, the poller's end at end of file, -1 from hu_memory_clear (Wine tells only the parent). */
    expect(CreateDirectoryW(gone, NULL) != 0, "a second directory made");
    expect(readable(fd, 5000) && hu_memory_clear(fd) > 0, "a second directory made: told");
    char *gone8 = utf8(gone);
    int gfd = hu_memory_watch(gone8);
    expect(gfd >= 0 && gfd != fd, "a second watch, its own");
    expect(RemoveDirectoryW(gone) != 0, "the watched directory removed");
    expect(readable(fd, 5000) && hu_memory_clear(fd) > 0, "the watched directory removed: told its parent");
    int ended = hu_memory_clear(gfd);
    printf("  (the removed directory's own watch: %s)\n", ended < 0 ? "ended" : "still open");
    hu_memory_unwatch(gfd);
    expect(GetFileAttributesW(gone) == INVALID_FILE_ATTRIBUTES, "the directory gone once its watch let go");
    expect(hu_memory_watch(gone8) == -1, "no watch on a directory not there");

    /* Let go with a read outstanding: at once, nothing left behind once the last watch went (the port's thread too). */
    hu_memory_unwatch(fd);
    hu_memory_unwatch(fd);  /* (twice: nothing) */
    expect(hu_count == 0 && hu_port == NULL && hu_thread == NULL, "the port and its thread ended with the last watch");
    DWORD handles_before = 0;
    GetProcessHandleCount(GetCurrentProcess(), &handles_before);
    for (int i = 0; i < 200; ++i) {
        int again = hu_memory_watch(root8);
        if (again < 0) { expect(0, "a watch made again"); break; }
        hu_memory_unwatch(again);
    }
    DWORD handles_after = 0;
    GetProcessHandleCount(GetCurrentProcess(), &handles_after);
    printf("  (handles: %lu before, %lu after)\n", (unsigned long)handles_before, (unsigned long)handles_after);
    expect(handles_after == handles_before, "no handle kept after 200 watches made and let go");

    DeleteFileW(file);
    RemoveDirectoryW(sub);
    RemoveDirectoryW(root);
    free(gone8);
    free(root8);
    printf(failed ? "FAILED\n" : "all passed\n");
    return failed;
}
