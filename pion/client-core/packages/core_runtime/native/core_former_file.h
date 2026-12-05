// Check for a legacy database without opening or creating one on a normal start.
#ifndef PION_CORE_FORMER_FILE_H
#define PION_CORE_FORMER_FILE_H
#include <stdint.h>
#include <string.h>
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#include <sys/stat.h>
#endif

int32_t pion_core_former_file(const char *bytes, int64_t size) {
    if (!bytes || size <= 0 || size >= 4096 || memchr(bytes, 0, (size_t)size)) return 0;
#ifdef _WIN32
    wchar_t path[4096];
    int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes, (int)size, path, 4095);
    if (!count) return 0;
    path[count] = 0;
    DWORD attributes = GetFileAttributesW(path);
    return attributes != INVALID_FILE_ATTRIBUTES && !(attributes & FILE_ATTRIBUTE_DIRECTORY);
#else
    char path[4096];
    memcpy(path, bytes, (size_t)size);
    path[size] = 0;
    struct stat info;
    return stat(path, &info) == 0 && S_ISREG(info.st_mode);
#endif
}
#endif
