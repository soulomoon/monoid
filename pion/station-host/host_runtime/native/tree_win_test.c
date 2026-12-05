/* host_tree_* on Windows, a child started as the host starts one (std/proc's pion_proc_spawn: its Job Object made and
   the child put in it before it runs): an agent gone at once (`--leader`), a process it started holding its stdin
   (`--holder`, this program too), the turn's write to it blocked on the full pipe; ending the tree from another thread
   ends that process and unblocks the write. Built with std/proc's proc_win.c of
   pion.lock's revision (its directory given by -I), and run on Windows (pipeline.yml's ui-windows) or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -I<pion>/std/proc/csrc -o tree_win_test.exe tree_win_test.c -lws2_32 -ladvapi32 */
#include "sock_fin.c"
#include "proc_win.c"

static void *child;
static volatile LONG let_go;

static DWORD WINAPI writer(LPVOID arg) {
    (void)arg;
    static uint8_t chunk[65536];
    char error[128];
    for (int i = 0; i < 256; ++i) if (pion_proc_write(child, chunk, (int32_t)sizeof chunk, error, (int32_t)sizeof error) < 0) break;
    InterlockedExchange(&let_go, 1);
    return 0;
}

static int failed = 0;

static void expect(int ok, const char *what) {
    printf("%s %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) failed = 1;
}

/* The agent: starts the holder on its own stdin, says its id in `file`, and exits at once. */
static int leader(const char *file) {
    wchar_t self[MAX_PATH], line[MAX_PATH + 16];
    GetModuleFileNameW(NULL, self, MAX_PATH);
    swprintf(line, MAX_PATH + 16, L"\"%ls\" --holder", self);
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof si);
    si.cb = sizeof si;
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    SetHandleInformation(si.hStdInput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    if (!CreateProcessW(NULL, line, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) return 1;
    FILE *f = fopen(file, "w");
    if (!f) return 1;
    fprintf(f, "%lu\n", (unsigned long)pi.dwProcessId);
    fclose(f);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 0;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    if (argc > 1 && strcmp(argv[1], "--holder") == 0) { Sleep(INFINITE); return 0; }
    if (argc > 2 && strcmp(argv[1], "--leader") == 0) return leader(argv[2]);
    char self[MAX_PATH], file[MAX_PATH + 32];
    GetModuleFileNameA(NULL, self, MAX_PATH);
    snprintf(file, sizeof file, "%s.holder-%lu", self, (unsigned long)GetCurrentProcessId());
    const char *args[] = { self, "--leader", file };
    char error[256] = "";
    child = pion_proc_spawn(args, 3, NULL, NULL, NULL, 0, NULL, 0, 0, error, (int32_t)sizeof error);
    expect(child != NULL, "started as std/proc starts a child");
    if (!child) { printf("  %s\n", error); return 1; }
    int pid = pion_proc_pid(child);
    /* (as the host takes it: after the spawn returned, the child perhaps already gone) */
    int64_t tree = host_tree_open(child, pid);
    HANDLE agent = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)pid);
    expect(agent != NULL && WaitForSingleObject(agent, 10000) == WAIT_OBJECT_0, "the agent exited, what it started holding its stdin");
    if (agent) CloseHandle(agent);
    unsigned long holder_id = 0;
    FILE *f = fopen(file, "r");
    if (f) { if (fscanf(f, "%lu", &holder_id) != 1) holder_id = 0; fclose(f); }
    DeleteFileA(file);
    HANDLE holder = holder_id ? OpenProcess(SYNCHRONIZE, FALSE, (DWORD)holder_id) : NULL;
    expect(holder != NULL && WaitForSingleObject(holder, 0) == WAIT_TIMEOUT, "what it started still running");
    HANDLE t = CreateThread(NULL, 0, writer, NULL, 0, NULL);
    expect(WaitForSingleObject(t, 500) == WAIT_TIMEOUT && !let_go, "a write to it blocked");
    expect(host_tree_kill(tree, pid) == 0, "its tree ended from another thread");
    expect(WaitForSingleObject(t, 5000) == WAIT_OBJECT_0, "the write let go");
    expect(holder != NULL && WaitForSingleObject(holder, 5000) == WAIT_OBJECT_0, "what it started ended");
    if (holder) CloseHandle(holder);
    host_tree_close(tree);
    CloseHandle(t);
    pion_proc_close(child);
    /* (a handle closed since is none: a slot taken by generation) */
    expect(host_tree_kill(tree, pid) == 0, "a closed child's tree: nothing to end");
    return failed;
}
