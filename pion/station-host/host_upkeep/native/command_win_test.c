/* command.c's program lookup on Windows, under a directory named outside the system's code page (a user's own name
   in Chinese). Built and run on Windows (pipeline.yml's ui-windows), or under Wine:
   x86_64-w64-mingw32-gcc -std=c11 -O1 -o command_win_test.exe command_win_test.c -lws2_32 && wine command_win_test.exe */
#include "command.c"

static int failed = 0;

static void expect(int ok, const char *what) {
    printf("%s %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) failed = 1;
}

static int make_file(const wchar_t *path) {
    HANDLE h = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return 0;
    CloseHandle(h);
    return 1;
}

static char *utf8(const wchar_t *w) {
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    char *s = (char *)malloc((size_t)n);
    WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
    return s;
}

/* A process started with `PATH` naming the Chinese directory, as the station inherits it: what machine_logins.pion
   reads of it (upkeep_env) and finds on it (upkeep_program_on), where the C runtime's getenv has `?`s. */
static int inherited(void) {
    int n = 0;
    char *path = upkeep_env("PATH", &n);
    const char *crt = getenv("PATH");
    printf("  (the C runtime's PATH: %s)\n", crt ? crt : "(none)");
    expect(path != NULL && n == (int)strlen(path) && strstr(path, "\xe5\xbc\xa0\xe4\xb8\x89 bin") != NULL, "an inherited PATH read whole, in UTF-8");
    expect(path != NULL && upkeep_program_on(path, "probe"), "a program found on the inherited PATH");
    expect(path != NULL && !upkeep_program_on(path, "absent"), "and no other");
    expect(upkeep_env("STILLFAIL_NOT_SET_HERE", &n) == NULL, "a variable not set: none");
    free(path);
    return failed;
}

static int run_inheriting(const wchar_t *path) {
    wchar_t self[MAX_PATH];
    GetModuleFileNameW(NULL, self, MAX_PATH);
    wchar_t line[MAX_PATH + 16];
    swprintf(line, MAX_PATH + 16, L"\"%ls\" inherited", self);
    SetEnvironmentVariableW(L"PATH", path);
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof si);
    si.cb = sizeof si;
    if (!CreateProcessW(NULL, line, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) return 1;
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int)code;
}

static int query_child(int argc, const char *mode) {
    /* The C main's argv may be narrow. Check the UTF-16 argument the OS received. */
    if (argc != 3 || !wcsstr(GetCommandLineW(), L"\\\u5f20\u4e09 bin\"")) return 2;
    if (strcmp(mode, "query-empty") == 0) return 0;
    if (strcmp(mode, "query-stdout") == 0) {
        fputs("query stdout", stdout);
        return 0;
    }
    if (strcmp(mode, "query-stderr") == 0) {
        fputs("query stderr", stderr);
        return 128;
    }
    return 2;
}

static void check_queries(const char *unicode_path) {
    wchar_t self[MAX_PATH];
    DWORD n = GetModuleFileNameW(NULL, self, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) {
        expect(0, "get the query test executable's absolute path");
        return;
    }
    char *program = utf8(self);
    static const struct {
        const char *mode;
        const char *output;
        int code;
        const char *check;
    } cases[] = {
        { "query-empty", "", 0, "a query without a cancellation socket can exit 0 with empty output" },
        { "query-stdout", "query stdout", 0, "a query receives the quoted Unicode path and captures stdout" },
        { "query-stderr", "query stderr", 128, "a query captures stderr and the nonzero exit code" },
    };
    for (size_t i = 0; i < sizeof cases / sizeof cases[0]; ++i) {
        char packed[8 * MAX_PATH];
        int len = snprintf(packed, sizeof packed, "%s%c%s%c%s", program, 0, cases[i].mode, 0, unicode_path);
        if (len < 0 || (size_t)len >= sizeof packed) {
            expect(0, "pack the test arguments");
            break;
        }
        int size = 0, code = -1;
        char *out = upkeep_git_query(packed, len + 1, 3, 5000, &size, &code);
        expect(out && code == cases[i].code && size == (int)strlen(cases[i].output) &&
               memcmp(out, cases[i].output, size) == 0, cases[i].check);
        free(out);
        if (i == 0) {
            out = upkeep_command_stdin(packed, len + 1, 3, NULL, -1, 5000, &size);
            expect(!out && size == 0, "an ordinary command still requires a cancellation socket");
            free(out);
        }
    }
    free(program);
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "inherited") == 0) return inherited();
    if (argc > 1 && strncmp(argv[1], "query-", 6) == 0) return query_child(argc, argv[1]);
    wchar_t tmp[MAX_PATH], dir[MAX_PATH], bin[MAX_PATH], exe[MAX_PATH], shim_dir[MAX_PATH], shim[MAX_PATH];
    GetTempPathW(MAX_PATH, tmp);
    swprintf(dir, MAX_PATH, L"%ls\u7ad9\u70b9-%lu", tmp, (unsigned long)GetCurrentProcessId());
    swprintf(bin, MAX_PATH, L"%ls\\\u5f20\u4e09 bin", dir);
    swprintf(exe, MAX_PATH, L"%ls\\probe.exe", bin);
    swprintf(shim_dir, MAX_PATH, L"%ls\\\u674e\u56db", dir);
    swprintf(shim, MAX_PATH, L"%ls\\probe2.cmd", shim_dir);
    CreateDirectoryW(dir, NULL);
    CreateDirectoryW(bin, NULL);
    CreateDirectoryW(shim_dir, NULL);
    expect(make_file(exe) && make_file(shim), "made the programs under a Chinese directory");
    char *bin8 = utf8(bin), *shim8 = utf8(shim_dir);

    /* The PATH given (as machine_logins.pion gives it): UTF-8. */
    {
        char path_set[4 * MAX_PATH];
        snprintf(path_set, sizeof path_set, "PATH=C:\\nowhere;%s", bin8);
        char *argv[] = { "env", path_set, "probe", "--version", NULL };
        cmd_launch_t l = { 0 };
        int ok = cmd_launch_env(argv, 4, &l);
        expect(ok && l.app && wcscmp(l.app, exe) == 0, "an .exe on the PATH given");
        cmd_launch_free(&l);
    }
    /* This process's own PATH. */
    {
        wchar_t own[2 * MAX_PATH];
        swprintf(own, 2 * MAX_PATH, L"C:\\nowhere;%ls;%ls", bin, shim_dir);
        SetEnvironmentVariableW(L"PATH", own);
        char *argv[] = { "env", "probe", NULL };
        cmd_launch_t l = { 0 };
        int ok = cmd_launch_env(argv, 2, &l);
        expect(ok && l.app && wcscmp(l.app, exe) == 0, "an .exe on this process's PATH");
        cmd_launch_free(&l);
        char *argv2[] = { "env", "probe2", "login", NULL };
        cmd_launch_t s = { 0 };
        ok = cmd_launch_env(argv2, 3, &s);
        expect(ok && s.line && wcsstr(s.line, shim) != NULL, "an npm shim on this process's PATH, run by cmd.exe");
        cmd_launch_free(&s);
        char *argv3[] = { "env", "absent", NULL };
        cmd_launch_t a = { 0 };
        expect(!cmd_launch_env(argv3, 2, &a), "a program on no directory of the PATH is not found");
        cmd_launch_free(&a);
    }
    {
        wchar_t own[2 * MAX_PATH];
        swprintf(own, 2 * MAX_PATH, L"C:\\nowhere;%ls", bin);
        expect(run_inheriting(own) == 0, "a process inheriting that PATH reads and finds as the station does");
    }
    check_queries(bin8);
    DeleteFileW(exe);
    DeleteFileW(shim);
    RemoveDirectoryW(bin);
    RemoveDirectoryW(shim_dir);
    RemoveDirectoryW(dir);
    free(bin8);
    free(shim8);
    return failed;
}
