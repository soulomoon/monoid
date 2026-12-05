/* host_seed on Windows, first starts racing: 128 new directories, four threads each asking at once (as four `id`s of
   a new station do), every one given the same seed and none refused. Built and run on Windows (pipeline.yml's
   ui-windows), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -o identity_win_test.exe identity_win_test.c -lws2_32 -ladvapi32 -lbcrypt */
#include "../../host_runtime/native/sock_fin.c"
#include "identity.c"

/* (std/proc's, which host_tree_kill calls: none started here) */
int32_t pion_proc_signal_tree(void *h, int32_t force, char *err_buf, int32_t err_cap) {
    (void)h; (void)force; (void)err_buf; (void)err_cap;
    return 0;
}

#define DIRS 128
#define RACERS 4

static char dir[MAX_PATH];
static unsigned char seeds[RACERS][32];
static int answers[RACERS];
static HANDLE go;

static DWORD WINAPI racer(LPVOID arg) {
    int i = (int)(intptr_t)arg;
    WaitForSingleObject(go, INFINITE);
    answers[i] = host_seed(dir, seeds[i]);
    return 0;
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    char base[MAX_PATH];
    GetTempPathA(MAX_PATH, base);
    int refused = 0, differ = 0;
    for (int n = 0; n < DIRS; ++n) {
        snprintf(dir, sizeof dir, "%sseed-race-%lu-%d", base, (unsigned long)GetCurrentProcessId(), n);
        if (!CreateDirectoryA(dir, NULL)) { printf("FAIL cannot make %s\n", dir); return 1; }
        go = CreateEventW(NULL, TRUE, FALSE, NULL);
        HANDLE t[RACERS];
        for (int i = 0; i < RACERS; ++i) t[i] = CreateThread(NULL, 0, racer, (LPVOID)(intptr_t)i, 0, NULL);
        SetEvent(go);
        WaitForMultipleObjects(RACERS, t, TRUE, INFINITE);
        int first = -1;
        for (int i = 0; i < RACERS; ++i) {
            CloseHandle(t[i]);
            if (answers[i] != 0) ++refused;
            else if (first < 0) first = i;
            else if (memcmp(seeds[i], seeds[first], 32) != 0) ++differ;
        }
        CloseHandle(go);
        /* what is left: secret.key alone, no temporary seed */
        char pattern[MAX_PATH + 8];
        snprintf(pattern, sizeof pattern, "%s\\*", dir);
        WIN32_FIND_DATAA f;
        HANDLE h = FindFirstFileA(pattern, &f);
        int others = 0;
        if (h != INVALID_HANDLE_VALUE) {
            do {
                if (strcmp(f.cFileName, ".") && strcmp(f.cFileName, "..") && strcmp(f.cFileName, "secret.key")) ++others;
                char p[MAX_PATH * 2];
                snprintf(p, sizeof p, "%s\\%s", dir, f.cFileName);
                if (!(f.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) DeleteFileA(p);
            } while (FindNextFileA(h, &f));
            FindClose(h);
        }
        RemoveDirectoryA(dir);
        if (others) { printf("FAIL %s: %d temporary seeds left\n", dir, others); return 1; }
    }
    printf("%s %d of %d first starts refused\n", refused ? "FAIL" : "ok", refused, DIRS * RACERS);
    printf("%s %d given another seed than the first answered\n", differ ? "FAIL" : "ok", differ);
    return refused || differ;
}
