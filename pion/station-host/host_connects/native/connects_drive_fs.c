#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <fcntl.h>
#include <io.h>
#include <string.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

wchar_t *hc_win_wide(const char *text) {
  int n = text ? MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, NULL, 0) : 0;
  wchar_t *wide = n ? malloc((size_t)n * sizeof(*wide)) : NULL;
  if (wide && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text, -1, wide, n)) {
    free(wide);
    wide = NULL;
  }
  return wide;
}

char *hc_win_utf8(const wchar_t *wide, int32_t *out_len) {
  int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide, -1, NULL, 0, NULL, NULL);
  char *text = n ? malloc((size_t)n) : NULL;
  if (text && !WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide, -1, text, n, NULL, NULL)) {
    free(text);
    return NULL;
  }
  if (text && out_len) *out_len = n - 1;
  return text;
}

wchar_t *hc_win_path(const char *path) {
  wchar_t *wide = hc_win_wide(path);
  if (!wide || !*wide) { free(wide); SetLastError(ERROR_INVALID_NAME); return NULL; }
  for (wchar_t *p = wide; *p; ++p) if (*p == L'/') *p = L'\\';
  // Filesystem calls never take a device namespace. Convert ordinary drive and UNC
  // paths to an extended-length path after Win32 has resolved relative components.
  if (wcsncmp(wide, L"\\\\?\\", 4) == 0 || wcsncmp(wide, L"\\\\.\\", 4) == 0) {
    free(wide);
    SetLastError(ERROR_INVALID_NAME);
    return NULL;
  }
  DWORD cap = GetFullPathNameW(wide, 0, NULL, NULL);
  wchar_t *abs = cap && cap <= 32760 ? malloc(((size_t)cap + 8) * sizeof(*abs)) : NULL;
  DWORD n = abs ? GetFullPathNameW(wide, cap, abs + 8, NULL) : 0;
  free(wide);
  if (!n || n >= cap) { free(abs); SetLastError(ERROR_INVALID_NAME); return NULL; }
  if (abs[8] == L'\\' && abs[9] == L'\\') {
    memmove(abs + 8, abs + 10, (n - 1) * sizeof(*abs));
    memcpy(abs, L"\\\\?\\UNC\\", 8 * sizeof(*abs));
  } else if (n >= 3 && abs[9] == L':' && abs[10] == L'\\') {
    memmove(abs + 4, abs + 8, (n + 1) * sizeof(*abs));
    memcpy(abs, L"\\\\?\\", 4 * sizeof(*abs));
  } else {
    free(abs);
    SetLastError(ERROR_INVALID_NAME);
    return NULL;
  }
  return abs;
}

int hc_win_errno(DWORD error) {
  switch (error) {
    case ERROR_FILE_NOT_FOUND: case ERROR_PATH_NOT_FOUND: case ERROR_INVALID_DRIVE: return ENOENT;
    case ERROR_ACCESS_DENIED: case ERROR_PRIVILEGE_NOT_HELD: case ERROR_SHARING_VIOLATION: return EACCES;
    case ERROR_ALREADY_EXISTS: case ERROR_FILE_EXISTS: return EEXIST;
    case ERROR_DIR_NOT_EMPTY: return ENOTEMPTY;
    case ERROR_DIRECTORY: return ENOTDIR;
    case ERROR_INVALID_NAME: case ERROR_INVALID_PARAMETER: return EINVAL;
    case ERROR_FILENAME_EXCED_RANGE: return ENAMETOOLONG;
    case ERROR_NOT_SAME_DEVICE: return EXDEV;
    case ERROR_DISK_FULL: case ERROR_HANDLE_DISK_FULL: return ENOSPC;
    case ERROR_CANT_ACCESS_FILE: return ELOOP;
    default: return EIO;
  }
}

int hc_win_kind(HANDLE h, int64_t *size, int64_t *mtime) {
  BY_HANDLE_FILE_INFORMATION info;
  if (GetFileType(h) != FILE_TYPE_DISK) return -EACCES;
  if (!GetFileInformationByHandle(h, &info)) return -hc_win_errno(GetLastError());
  int kind = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? 2 : 1;
  if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
    FILE_ATTRIBUTE_TAG_INFO tag;
    if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &tag, sizeof(tag)))
      return -hc_win_errno(GetLastError());
    if (IsReparseTagNameSurrogate(tag.ReparseTag)) kind = 3;
  }
  if (size) *size = kind == 2 ? 0 : (int64_t)(((uint64_t)info.nFileSizeHigh << 32) | info.nFileSizeLow);
  uint64_t ticks = ((uint64_t)info.ftLastWriteTime.dwHighDateTime << 32) | info.ftLastWriteTime.dwLowDateTime;
  if (mtime) *mtime = (int64_t)(ticks / 10000) - INT64_C(11644473600000);
  return kind;
}

HANDLE hc_win_open_path(const char *path, DWORD access, DWORD disposition, DWORD flags, DWORD share) {
  wchar_t *wide = hc_win_path(path);
  if (!wide) return INVALID_HANDLE_VALUE;
  HANDLE h = CreateFileW(wide, access, share, NULL, disposition, flags, NULL);
  DWORD error = GetLastError();
  free(wide);
  SetLastError(error);
  return h;
}

#define HC_SHARE (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
#define HC_DIR_SHARE (FILE_SHARE_READ | FILE_SHARE_WRITE)

static HANDLE hc_win_guarded(const char *path, ACCESS_MASK access, ULONG create, ULONG options, DWORD share, int *error);
static wchar_t *hc_win_final(HANDLE h);
int hc_path_rename(const char *src, const char *dst);
int hc_path_unlink(const char *path);

int hc_path_stat(const char *path, int follow, int64_t *out_size, int64_t *out_mtime_ms) {
  DWORD flags = FILE_FLAG_BACKUP_SEMANTICS | (follow ? 0 : FILE_FLAG_OPEN_REPARSE_POINT);
  HANDLE h = hc_win_open_path(path, FILE_READ_ATTRIBUTES, OPEN_EXISTING, flags, HC_SHARE);
  if (h == INVALID_HANDLE_VALUE) return -hc_win_errno(GetLastError());
  int kind = hc_win_kind(h, out_size, out_mtime_ms);
  CloseHandle(h);
  return kind;
}

char *hc_path_read_dir(const char *path, int32_t *out_len) {
  if (out_len) *out_len = 0;
  int error;
  HANDLE dir = hc_win_guarded(path, FILE_LIST_DIRECTORY, FILE_OPEN, FILE_DIRECTORY_FILE, HC_DIR_SHARE, &error);
  if (dir == INVALID_HANDLE_VALUE) return NULL;
  wchar_t *wide = hc_win_final(dir);
  if (!wide) { CloseHandle(dir); return NULL; }
  size_t n = wcslen(wide);
  wchar_t *glob = realloc(wide, (n + 3) * sizeof(*glob));
  if (!glob) { free(wide); CloseHandle(dir); return NULL; }
  if (n && glob[n - 1] != L'\\') glob[n++] = L'\\';
  glob[n++] = L'*';
  glob[n] = 0;
  WIN32_FIND_DATAW entry;
  HANDLE find = FindFirstFileW(glob, &entry);
  error = (int)GetLastError();
  free(glob);
  if (find == INVALID_HANDLE_VALUE && error != ERROR_FILE_NOT_FOUND) { CloseHandle(dir); return NULL; }
  size_t used = 0, cap = 512;
  char *buf = malloc(cap);
  if (!buf) { if (find != INVALID_HANDLE_VALUE) FindClose(find); CloseHandle(dir); return NULL; }
  if (find != INVALID_HANDLE_VALUE) {
    do {
      if (!wcscmp(entry.cFileName, L".") || !wcscmp(entry.cFileName, L"..")) continue;
      int32_t bytes = 0;
      char *name = hc_win_utf8(entry.cFileName, &bytes);
      if (!name || used + (size_t)bytes + 2 > INT32_MAX) {
        free(name); free(buf); FindClose(find); CloseHandle(dir); return NULL;
      }
      if (used + (size_t)bytes + 2 > cap) {
        cap = (used + (size_t)bytes + 2) * 2;
        char *next = realloc(buf, cap);
        if (!next) { free(name); free(buf); FindClose(find); CloseHandle(dir); return NULL; }
        buf = next;
      }
      memcpy(buf + used, name, (size_t)bytes + 1);
      used += (size_t)bytes + 1;
      free(name);
    } while (FindNextFileW(find, &entry));
    error = GetLastError();
    FindClose(find);
    if (error != ERROR_NO_MORE_FILES) { free(buf); CloseHandle(dir); return NULL; }
  }
  CloseHandle(dir);
  buf[used] = '\0';
  if (out_len) *out_len = (int32_t)used;
  return buf;
}

char *hc_win_read(HANDLE h, int64_t offset, int64_t length, int32_t *out_len,
                  int64_t *out_total, int64_t *out_mtime_ms) {
  int64_t total = 0;
  if (hc_win_kind(h, &total, out_mtime_ms) != 1) return NULL;
  if (out_total) *out_total = total;
  int64_t avail = total > offset ? total - offset : 0;
  int64_t want = length < 0 || length > avail ? avail : length;
  char *buf = malloc((size_t)want + 1);
  if (!buf) return NULL;
  LARGE_INTEGER at = { .QuadPart = offset };
  DWORD got = 0;
  if (want && (!SetFilePointerEx(h, at, NULL, FILE_BEGIN) ||
               !ReadFile(h, buf, (DWORD)want, &got, NULL))) {
    free(buf);
    return NULL;
  }
  buf[got] = '\0';
  if (out_len) *out_len = (int32_t)got;
  return buf;
}

int hc_win_write(HANDLE h, int64_t offset, const char *data, int32_t len, int truncate, int64_t *size) {
  if (hc_win_kind(h, NULL, NULL) != 1) return -ELOOP;
  LARGE_INTEGER at = { .QuadPart = offset };
  if (!SetFilePointerEx(h, at, NULL, FILE_BEGIN)) return -hc_win_errno(GetLastError());
  for (int32_t done = 0; done < len;) {
    DWORD n;
    if (!WriteFile(h, data + done, (DWORD)(len - done), &n, NULL)) return -hc_win_errno(GetLastError());
    if (!n) return -EIO;
    done += (int32_t)n;
  }
  if (truncate && !SetEndOfFile(h)) return -hc_win_errno(GetLastError());
  LARGE_INTEGER final;
  if (size && !GetFileSizeEx(h, &final)) return -hc_win_errno(GetLastError());
  if (size) *size = final.QuadPart;
  return 0;
}

char *hc_path_read_range(const char *path, int64_t offset, int64_t length, int32_t *out_len,
                         int64_t *out_total, int64_t *out_mtime_ms) {
  if (out_len) *out_len = 0;
  if (out_total) *out_total = 0;
  if (out_mtime_ms) *out_mtime_ms = 0;
  if (offset < 0) return NULL;
  int error;
  HANDLE h = hc_win_guarded(path, GENERIC_READ, FILE_OPEN, FILE_NON_DIRECTORY_FILE, HC_SHARE, &error);
  if (h == INVALID_HANDLE_VALUE) return NULL;
  const int64_t limit = 64 * 1024 * 1024;
  char *result = hc_win_read(h, offset, length < 0 || length > limit ? limit : length,
                             out_len, out_total, out_mtime_ms);
  CloseHandle(h);
  return result;
}

int hc_path_write_at(const char *path, int64_t offset, const char *data, int32_t len, int create_flag, int64_t *out_size) {
  if (offset < 0 || len < 0 || offset > INT64_MAX - len) return -EINVAL;
  ULONG disposition = create_flag == 2 ? FILE_CREATE : create_flag ? FILE_OPEN_IF : FILE_OPEN;
  int rc;
  HANDLE h = hc_win_guarded(path, GENERIC_READ | GENERIC_WRITE, disposition, FILE_NON_DIRECTORY_FILE, HC_SHARE, &rc);
  if (h == INVALID_HANDLE_VALUE) return rc == -ELOOP ? -1001 : rc;
  rc = hc_win_write(h, offset, data, len, 0, out_size);
  CloseHandle(h);
  return rc;
}

char *hc_random_hex(int32_t nbytes, int32_t *out_len) {
  if (out_len) *out_len = 0;
  unsigned char raw[64];
  if (nbytes <= 0 || nbytes > (int32_t)sizeof(raw) ||
      BCryptGenRandom(NULL, raw, (ULONG)nbytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return NULL;
  char *out = malloc((size_t)nbytes * 2 + 1);
  if (!out) return NULL;
  const char hex[] = "0123456789abcdef";
  for (int32_t i = 0; i < nbytes; ++i) {
    out[i * 2] = hex[raw[i] >> 4];
    out[i * 2 + 1] = hex[raw[i] & 15];
  }
  out[nbytes * 2] = '\0';
  if (out_len) *out_len = nbytes * 2;
  return out;
}

int hc_path_write_atomic(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -EINVAL;
  char *nonce = hc_random_hex(12, NULL);
  if (!nonce) return -EIO;
  size_t n = strlen(path) + strlen(nonce) + sizeof(".tmp.");
  char *tmp = malloc(n);
  if (!tmp) { free(nonce); return -ENOMEM; }
  snprintf(tmp, n, "%s.tmp.%s", path, nonce);
  free(nonce);
  int rc;
  HANDLE h = hc_win_guarded(tmp, GENERIC_WRITE, FILE_CREATE, FILE_NON_DIRECTORY_FILE, 0, &rc);
  if (h != INVALID_HANDLE_VALUE) {
    rc = hc_win_write(h, 0, data, len, 0, NULL);
    if (!rc && !FlushFileBuffers(h)) rc = -hc_win_errno(GetLastError());
    CloseHandle(h);
    if (!rc) rc = hc_path_rename(tmp, path);
    if (rc) hc_path_unlink(tmp);
  }
  free(tmp);
  return rc;
}

static TOKEN_USER *hc_token_user(void) {
  HANDLE token;
  DWORD bytes = 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
  GetTokenInformation(token, TokenUser, NULL, 0, &bytes);
  TOKEN_USER *user = bytes ? malloc(bytes) : NULL;
  if (user && !GetTokenInformation(token, TokenUser, user, bytes, &bytes)) { free(user); user = NULL; }
  CloseHandle(token);
  return user;
}

long long hc_euid(void) {
  // The ZIP directory name uses a stable per-user number on every platform.
  TOKEN_USER *user = hc_token_user();
  if (!user) return -1;
  unsigned char *sid = user->User.Sid;
  uint64_t hash = UINT64_C(14695981039346656037);
  for (DWORD i = 0, n = GetLengthSid(sid); i < n; ++i) hash = (hash ^ sid[i]) * UINT64_C(1099511628211);
  free(user);
  return (long long)(hash & INT64_MAX);
}

int hc_path_mkdir(const char *path, int mode) {
  wchar_t *wide = hc_win_path(path);
  if (!wide) return -EINVAL;
  int rc = -EACCES;
  if (mode & 077) {
    rc = CreateDirectoryW(wide, NULL) ? 0 : -hc_win_errno(GetLastError());
  } else {
    TOKEN_USER *user = hc_token_user();
    if (user) {
      EXPLICIT_ACCESSW ace = { .grfAccessPermissions = FILE_ALL_ACCESS, .grfAccessMode = SET_ACCESS,
        .grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        .Trustee = { .TrusteeForm = TRUSTEE_IS_SID, .TrusteeType = TRUSTEE_IS_USER, .ptstrName = user->User.Sid } };
      PACL acl = NULL;
      SECURITY_DESCRIPTOR sd;
      if (SetEntriesInAclW(1, &ace, NULL, &acl) == ERROR_SUCCESS &&
          InitializeSecurityDescriptor(&sd, SECURITY_DESCRIPTOR_REVISION) &&
          SetSecurityDescriptorOwner(&sd, user->User.Sid, FALSE) &&
          SetSecurityDescriptorDacl(&sd, TRUE, acl, FALSE) &&
          SetSecurityDescriptorControl(&sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED)) {
        SECURITY_ATTRIBUTES sa = { sizeof(sa), &sd, FALSE };
        rc = CreateDirectoryW(wide, &sa) ? 0 : -hc_win_errno(GetLastError());
      }
      if (acl) LocalFree(acl);
      free(user);
    }
  }
  free(wide);
  return rc;
}

int hc_path_private_dir(const char *path) {
  HANDLE h = hc_win_open_path(path, READ_CONTROL | FILE_READ_ATTRIBUTES, OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, HC_SHARE);
  if (h == INVALID_HANDLE_VALUE) return 0;
  TOKEN_USER *user = hc_token_user();
  PSID owner = NULL;
  PACL acl = NULL;
  PSECURITY_DESCRIPTOR sd = NULL;
  int ok = user && hc_win_kind(h, NULL, NULL) == 2 &&
      GetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                      &owner, NULL, &acl, NULL, &sd) == ERROR_SUCCESS &&
      owner && EqualSid(owner, user->User.Sid) && acl && acl->AceCount > 0;
  for (DWORD i = 0; ok && i < acl->AceCount; ++i) {
    ACCESS_ALLOWED_ACE *ace = NULL;
    ok = GetAce(acl, i, (void **)&ace) && ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
         EqualSid(&ace->SidStart, user->User.Sid);
  }
  if (sd) LocalFree(sd);
  free(user);
  CloseHandle(h);
  return ok;
}

int hc_path_finish_upload(const char *path, int64_t total) {
  int error;
  HANDLE h = hc_win_guarded(path, GENERIC_WRITE, FILE_OPEN, FILE_NON_DIRECTORY_FILE, HC_SHARE, &error);
  if (h == INVALID_HANDLE_VALUE) return error;
  int64_t size;
  int rc = 0;
  if (hc_win_kind(h, &size, NULL) != 1) {
    rc = -ELOOP;
  } else if (size < total) {
    rc = -EIO;
  } else {
    rc = hc_win_write(h, total, NULL, 0, 1, NULL);
    if (rc == 0 && !FlushFileBuffers(h)) rc = -hc_win_errno(GetLastError());
  }
  CloseHandle(h);
  return rc;
}

static wchar_t *hc_win_final(HANDLE h) {
  const DWORD flags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
  DWORD cap = GetFinalPathNameByHandleW(h, NULL, 0, flags);
  wchar_t *name = cap && cap <= 32768 ? malloc((size_t)cap * sizeof(*name)) : NULL;
  DWORD got = name ? GetFinalPathNameByHandleW(h, name, cap, flags) : 0;
  if (!got || got >= cap) { free(name); return NULL; }
  return name;
}

char *hc_fs_realpath_raw(const char *path, int32_t *out_len) {
  if (out_len) *out_len = 0;
  HANDLE h = hc_win_open_path(path, FILE_READ_ATTRIBUTES, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, HC_SHARE);
  if (h == INVALID_HANDLE_VALUE) return NULL;
  wchar_t *full = hc_win_final(h);
  CloseHandle(h);
  if (!full) return NULL;
  wchar_t *name = full + 4;
  if (wcsncmp(full, L"\\\\?\\UNC\\", 8) == 0) {
    name = full + 6;
    name[0] = L'\\';
  }
  for (wchar_t *p = name; *p; ++p) if (*p == L'\\') *p = L'/';
  char *result = hc_win_utf8(name, out_len);
  free(full);
  return result;
}

int hc_path_is_absolute(const char *path) {
  if (!path || !path[0] || !path[1]) return 0;
  if ((path[0] == '/' || path[0] == '\\') && (path[1] == '/' || path[1] == '\\')) {
    if (!path[2] || path[2] == '.' || path[2] == '?' || path[2] == '/' || path[2] == '\\') return 0;
    const char *share = path + 2 + strcspn(path + 2, "/\\");
    return *share && share[1] && share[1] != '/' && share[1] != '\\';
  }
  return ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) &&
         path[1] == ':' && (path[2] == '/' || path[2] == '\\');
}

// Root and intermediate directory handles deny delete sharing while an operation
// traverses them. They cannot be renamed out of the tree during that operation.
static int hc_keep_dir(HANDLE h) {
  int fd = _open_osfhandle((intptr_t)h, _O_RDONLY | _O_NOINHERIT);
  if (fd < 0) { int error = errno; CloseHandle(h); return -error; }
  return fd;
}

int hc_fs_open_root(const char *path) {
  if (!hc_path_is_absolute(path)) return -EINVAL;
  HANDLE h = hc_win_open_path(path, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, HC_DIR_SHARE);
  if (h == INVALID_HANDLE_VALUE) return -hc_win_errno(GetLastError());
  int kind = hc_win_kind(h, NULL, NULL);
  if (kind == 2) return hc_keep_dir(h);
  CloseHandle(h);
  return kind < 0 ? kind : kind == 3 ? -ELOOP : -ENOTDIR;
}

int hc_fs_close_root(int fd) { return fd < 0 || _close(fd) == 0 ? 0 : -errno; }

int hc_win_drive_mask(void) { return (int)GetLogicalDrives(); }

static int hc_win_prefix(wchar_t *candidate, wchar_t *base, int within) {
  for (wchar_t *p = candidate; *p; ++p) if (*p == L'/') *p = L'\\';
  for (wchar_t *p = base; *p; ++p) if (*p == L'/') *p = L'\\';
  int n = (int)wcslen(base), m = (int)wcslen(candidate);
  while (m > 1 && candidate[m - 1] == L'\\') --m;
  while (n > 1 && base[n - 1] == L'\\') --n;
  return n > 0 && m >= n && CompareStringOrdinal(candidate, n, base, n, TRUE) == CSTR_EQUAL &&
         (m == n || (within && candidate[n] == L'\\'));
}

int hc_win_path_compare(const char *candidate, const char *base, int within) {
  wchar_t *a = hc_win_wide(candidate), *b = hc_win_wide(base);
  int ok = a && b && hc_win_prefix(a, b, within);
  free(a);
  free(b);
  return ok;
}

char *hc_win_path_key(const char *path, int32_t *out_len) {
  wchar_t *wide = hc_win_wide(path);
  if (!wide) return NULL;
  int n = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_UPPERCASE, wide, -1, NULL, 0, NULL, NULL, 0);
  wchar_t *upper = n ? malloc((size_t)n * sizeof(*upper)) : NULL;
  char *key = NULL;
  if (upper && LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_UPPERCASE, wide, -1, upper, n, NULL, NULL, 0))
    key = hc_win_utf8(upper, out_len);
  free(upper);
  free(wide);
  return key;
}

static int hc_valid_component(const wchar_t *name) {
  size_t chars = wcslen(name);
  if (!chars || chars > 255 || name[chars - 1] == L'.' || name[chars - 1] == L' ') return 0;
  for (const wchar_t *p = name; *p; ++p) {
    if (*p < 32 || wcschr(L"/\\:*?\"><|", *p)) return 0;
  }
  size_t first = wcscspn(name, L".");
  while (first && name[first - 1] == L' ') --first;
  const wchar_t *const reserved[] = { L"CON", L"PRN", L"AUX", L"NUL", L"CONIN$", L"CONOUT$" };
  for (size_t i = 0; i < sizeof(reserved) / sizeof(*reserved); ++i) {
    if (wcslen(reserved[i]) == first &&
        CompareStringOrdinal(name, (int)first, reserved[i], (int)first, TRUE) == CSTR_EQUAL) return 0;
  }
  if (first == 4 && wcschr(L"123456789\x00b9\x00b2\x00b3", name[3]) &&
      (CompareStringOrdinal(name, 3, L"COM", 3, TRUE) == CSTR_EQUAL ||
       CompareStringOrdinal(name, 3, L"LPT", 3, TRUE) == CSTR_EQUAL)) return 0;
  return 1;
}

int hc_win_valid_segment(const char *segment) {
  wchar_t *wide = hc_win_wide(segment);
  int ok = wide && hc_valid_component(wide);
  free(wide);
  return ok;
}

static int hc_below(HANDLE root, HANDLE child) {
  wchar_t *base = hc_win_final(root), *name = hc_win_final(child);
  int same = base && name && hc_win_prefix(name, base, 1);
  free(base);
  free(name);
  return same;
}

static int hc_nt_open(HANDLE parent, wchar_t *name, ACCESS_MASK access, ULONG disposition, ULONG options,
                      DWORD share, HANDLE *out) {
  size_t chars = wcslen(name);
  USHORT bytes = (USHORT)(chars * sizeof(*name));
  UNICODE_STRING component = { bytes, bytes, name };
  OBJECT_ATTRIBUTES attrs;
  InitializeObjectAttributes(&attrs, &component, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE, parent, NULL);
  IO_STATUS_BLOCK status;
  NTSTATUS rc = NtCreateFile(out, access | FILE_READ_ATTRIBUTES | SYNCHRONIZE, &attrs, &status, NULL,
      FILE_ATTRIBUTE_NORMAL, share, disposition, options | FILE_SYNCHRONOUS_IO_NONALERT, NULL, 0);
  if (rc >= 0) return 0;
  *out = INVALID_HANDLE_VALUE;
  DWORD error = RtlNtStatusToDosError(rc);
  return error == ERROR_REPARSE_POINT_ENCOUNTERED ? -ELOOP : -hc_win_errno(error);
}

// Whether a file system that refused FileIdInfo has no 128-bit ids to give: one that says it does not do the ask
// (FAT, an older NTFS), never ReFS, whose 64-bit index is not unique.
static int hc_no_file_id(HANDLE h, DWORD error) {
  if (error != ERROR_INVALID_FUNCTION && error != ERROR_NOT_SUPPORTED && error != ERROR_INVALID_PARAMETER) return 0;
  wchar_t fs[MAX_PATH + 1];
  if (!GetVolumeInformationByHandleW(h, NULL, 0, NULL, NULL, NULL, fs, MAX_PATH + 1)) return 0;
  return CompareStringOrdinal(fs, -1, L"ReFS", -1, TRUE) != CSTR_EQUAL;
}

// The file a handle is, volume and id: the 128-bit id FileIdInfo gives, else, only where the file system has none
// (hc_no_file_id), the 64-bit index. Any other failure: not known the same.
static int hc_same_file(HANDLE a, HANDLE b) {
  FILE_ID_INFO ia, ib;
  int got_a = GetFileInformationByHandleEx(a, FileIdInfo, &ia, sizeof(ia));
  DWORD error_a = got_a ? 0 : GetLastError();
  int got_b = GetFileInformationByHandleEx(b, FileIdInfo, &ib, sizeof(ib));
  DWORD error_b = got_b ? 0 : GetLastError();
  if (got_a && got_b)
    return ia.VolumeSerialNumber == ib.VolumeSerialNumber && !memcmp(&ia.FileId, &ib.FileId, sizeof(ia.FileId));
  if (got_a || got_b || !hc_no_file_id(a, error_a) || !hc_no_file_id(b, error_b)) return 0;
  BY_HANDLE_FILE_INFORMATION fa, fb;
  return GetFileInformationByHandle(a, &fa) && GetFileInformationByHandle(b, &fb) &&
         fa.dwVolumeSerialNumber == fb.dwVolumeSerialNumber && fa.nFileIndexHigh == fb.nFileIndexHigh &&
         fa.nFileIndexLow == fb.nFileIndexLow;
}

// Open just one component by its pinned parent handle. Converting a trusted
// handle back to a pathname and opening that would race a junction replacement.
// The first open takes the reparse point itself, so a link is seen and refused.
// A reparse point that is not a link (OneDrive's placeholders, deduplicated
// files) is then opened again without FILE_OPEN_REPARSE_POINT, so its filter
// gives its contents, and kept only if it is still the same file.
static int hc_open_child(HANDLE parent, wchar_t *name, ACCESS_MASK access, ULONG disposition,
                         ULONG options, DWORD share, HANDLE *out) {
  *out = INVALID_HANDLE_VALUE;
  if (!hc_valid_component(name)) return -EINVAL;
  int rc = hc_nt_open(parent, name, access, disposition, options | FILE_OPEN_REPARSE_POINT, share, out);
  if (rc) return rc;
  int kind = hc_win_kind(*out, NULL, NULL);
  BY_HANDLE_FILE_INFORMATION info;
  if (kind > 0 && kind != 3 && GetFileInformationByHandle(*out, &info) &&
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
    HANDLE content;
    rc = hc_nt_open(parent, name, access, FILE_OPEN, options, share, &content);
    if (!rc && (!hc_same_file(*out, content) || hc_win_kind(content, NULL, NULL) != kind)) {
      CloseHandle(content);
      rc = -EAGAIN;
    }
    CloseHandle(*out);
    *out = rc ? INVALID_HANDLE_VALUE : content;
    return rc;
  }
  if (kind > 0 && kind != 3) return 0;
  CloseHandle(*out);
  *out = INVALID_HANDLE_VALUE;
  return kind == 3 ? -ELOOP : kind;
}

static int hc_walk_handle(HANDLE root, const char *rel, ACCESS_MASK access, ULONG disposition,
                          ULONG options, DWORD share, HANDLE *result) {
  *result = INVALID_HANDLE_VALUE;
  if (!rel) return -EINVAL;
  if (!*rel) {
    if (disposition != FILE_OPEN || options != FILE_DIRECTORY_FILE) return -EINVAL;
    // A fresh directory cursor for each listing, even if two callers list the same root.
    HANDLE dir = ReOpenFile(root, access | FILE_READ_ATTRIBUTES, share, FILE_FLAG_BACKUP_SEMANTICS);
    if (dir == INVALID_HANDLE_VALUE) return -hc_win_errno(GetLastError());
    *result = dir;
    return 0;
  }
  wchar_t *name = hc_win_wide(rel);
  if (!name) return -EINVAL;
  size_t max = wcslen(name) + 1;
  HANDLE *ancestors = malloc(max * sizeof(*ancestors));
  if (!ancestors) { free(name); return -ENOMEM; }
  size_t n = 0;
  HANDLE parent = root;
  int rc = 0;
  for (wchar_t *part = name; ; ) {
    wchar_t *slash = wcschr(part, L'/');
    if (!slash) {
      rc = hc_open_child(parent, part, access, disposition, options, share, result);
      break;
    }
    *slash = 0;
    HANDLE child;
    rc = hc_open_child(parent, part, FILE_LIST_DIRECTORY, FILE_OPEN, FILE_DIRECTORY_FILE, HC_DIR_SHARE, &child);
    if (rc) break;
    ancestors[n++] = child;
    parent = child;
    part = slash + 1;
  }
  if (!rc && !hc_below(root, *result)) {
    CloseHandle(*result);
    *result = INVALID_HANDLE_VALUE;
    rc = -EACCES;
  }
  while (n) CloseHandle(ancestors[--n]);
  free(ancestors);
  free(name);
  return rc;
}


static HANDLE hc_win_guarded(const char *path, ACCESS_MASK access, ULONG create, ULONG options, DWORD share, int *error) {
  wchar_t *wide = hc_win_path(path);
  *error = -EINVAL;
  if (!wide) return INVALID_HANDLE_VALUE;
  wchar_t *relative = wide + 7;
  if (wcsncmp(wide, L"\\\\?\\UNC\\", 8) == 0) {
    wchar_t *server = wcschr(wide + 8, L'\\');
    relative = server ? wcschr(server + 1, L'\\') : NULL;
    if (relative) ++relative;
  }
  char *rel = NULL;
  if (relative && *relative) {
    rel = hc_win_utf8(relative, NULL);
    if (!rel) { free(wide); return INVALID_HANDLE_VALUE; }
    for (char *p = rel; *p; ++p) if (*p == '\\') *p = '/';
    *relative = 0;
  }
  HANDLE root = CreateFileW(wide, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      HC_DIR_SHARE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  DWORD winerr = GetLastError();
  free(wide);
  if (root == INVALID_HANDLE_VALUE) {
    free(rel);
    *error = -hc_win_errno(winerr);
    return root;
  }
  HANDLE result = INVALID_HANDLE_VALUE;
  if (hc_win_kind(root, NULL, NULL) != 2) {
    *error = -ELOOP;
  } else if (rel) {
    *error = hc_walk_handle(root, rel, access, create, options, share, &result);
  } else if (create == FILE_OPEN && !(options & FILE_NON_DIRECTORY_FILE)) {
    result = ReOpenFile(root, access | FILE_READ_ATTRIBUTES, share, FILE_FLAG_BACKUP_SEMANTICS);
    *error = result == INVALID_HANDLE_VALUE ? -hc_win_errno(GetLastError()) : 0;
  }
  CloseHandle(root);
  free(rel);
  return result;
}

static int hc_win_move(const char *src, const char *dst, BOOL replace) {
  int error;
  HANDLE source = hc_win_guarded(src, DELETE, FILE_OPEN, 0, HC_SHARE, &error);
  if (source == INVALID_HANDLE_VALUE) return error;
  char *name = dst ? strdup(dst) : NULL;
  HANDLE parent = INVALID_HANDLE_VALUE;
  FILE_RENAME_INFORMATION *info = NULL;
  wchar_t *leaf = NULL;
  error = -EINVAL;
  if (!name) goto done;
  for (char *p = name; *p; ++p) if (*p == '\\') *p = '/';
  char *slash = strrchr(name, '/');
  if (!slash || !slash[1]) goto done;
  leaf = hc_win_wide(slash + 1);
  if (!leaf || !hc_valid_component(leaf)) goto done;
  // Retain a volume-root separator when the destination is C:/name.
  if (slash == name + 2 && name[1] == ':') slash[1] = 0;
  else *slash = 0;
  parent = hc_win_guarded(name, FILE_LIST_DIRECTORY, FILE_OPEN, FILE_DIRECTORY_FILE, HC_DIR_SHARE, &error);
  if (parent == INVALID_HANDLE_VALUE) goto done;
  size_t bytes = wcslen(leaf) * sizeof(*leaf);
  size_t len = offsetof(FILE_RENAME_INFORMATION, FileName) + bytes;
  if (len < sizeof(*info)) len = sizeof(*info);
  info = calloc(1, len);
  if (!info) { error = -ENOMEM; goto done; }
  info->ReplaceIfExists = replace != 0;
  info->RootDirectory = parent;
  info->FileNameLength = (ULONG)bytes;
  memcpy(info->FileName, leaf, bytes);
  IO_STATUS_BLOCK status;
  NTSTATUS rc = NtSetInformationFile(source, &status, info, (ULONG)len, FileRenameInformation);
  error = rc >= 0 ? 0 : -hc_win_errno(RtlNtStatusToDosError(rc));

done:
  if (parent != INVALID_HANDLE_VALUE) CloseHandle(parent);
  CloseHandle(source);
  free(info);
  free(leaf);
  free(name);
  return error;
}

int hc_path_rename(const char *src, const char *dst) { return hc_win_move(src, dst, TRUE); }
int hc_path_publish(const char *src, const char *dst, int replace) { return hc_win_move(src, dst, replace != 0); }

static int hc_win_remove(const char *path, int dir) {
  int error;
  HANDLE target = hc_win_guarded(path, DELETE, FILE_OPEN,
                                 dir ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE, HC_SHARE, &error);
  if (target == INVALID_HANDLE_VALUE) return error;
  FILE_DISPOSITION_INFO disposition = { TRUE };
  if (!SetFileInformationByHandle(target, FileDispositionInfo, &disposition, sizeof(disposition)))
    error = -hc_win_errno(GetLastError());
  CloseHandle(target);
  return error;
}

int hc_path_unlink(const char *path) { return hc_win_remove(path, 0); }
int hc_path_rmdir(const char *path) { return hc_win_remove(path, 1); }

static int hc_walk(int root_fd, const char *rel, ACCESS_MASK access, ULONG disposition,
                   ULONG options, DWORD share, HANDLE *result) {
  HANDLE root = root_fd < 0 ? INVALID_HANDLE_VALUE : (HANDLE)_get_osfhandle(root_fd);
  return root == INVALID_HANDLE_VALUE ? -EBADF : hc_walk_handle(root, rel, access, disposition, options, share, result);
}

int hc_fs_stat(int root_fd, const char *rel, int64_t *out_size, int64_t *out_mtime_ms) {
  HANDLE h;
  int rc = hc_walk(root_fd, rel ? rel : "", FILE_READ_ATTRIBUTES, FILE_OPEN,
                    rel && *rel ? 0 : FILE_DIRECTORY_FILE, HC_SHARE, &h);
  if (rc) return rc;
  int kind = hc_win_kind(h, out_size, out_mtime_ms);
  CloseHandle(h);
  return kind == 3 ? -ELOOP : kind;
}

int hc_fs_mkdir(int root_fd, const char *rel) {
  HANDLE h;
  int rc = hc_walk(root_fd, rel, FILE_LIST_DIRECTORY, FILE_CREATE, FILE_DIRECTORY_FILE, HC_DIR_SHARE, &h);
  if (!rc) CloseHandle(h);
  return rc;
}

int hc_fs_open_dir_under(int root_fd, const char *rel) {
  HANDLE h;
  int rc = hc_walk(root_fd, rel, FILE_LIST_DIRECTORY, FILE_OPEN, FILE_DIRECTORY_FILE, HC_DIR_SHARE, &h);
  return rc ? rc : hc_keep_dir(h);
}

int hc_fs_unlink(int root_fd, const char *rel, int is_dir) {
  HANDLE h;
  int rc = hc_walk(root_fd, rel, DELETE, FILE_OPEN, is_dir ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE,
                   HC_SHARE, &h);
  if (rc) return rc;
  FILE_DISPOSITION_INFO disposition = { TRUE };
  if (!SetFileInformationByHandle(h, FileDispositionInfo, &disposition, sizeof(disposition)))
    rc = -hc_win_errno(GetLastError());
  CloseHandle(h);
  return rc;
}

// One name in the root directory put in place of another there, atomically (POSIX renameat in one directory).
int hc_fs_rename(int root_fd, const char *from, const char *to) {
  if (!from || !to || strchr(from, '/') || strchr(to, '/')) return -EINVAL;
  HANDLE root = root_fd < 0 ? INVALID_HANDLE_VALUE : (HANDLE)_get_osfhandle(root_fd);
  if (root == INVALID_HANDLE_VALUE) return -EBADF;
  wchar_t *leaf = hc_win_wide(to);
  if (!leaf || !hc_valid_component(leaf)) { free(leaf); return -EINVAL; }
  HANDLE source;
  int rc = hc_walk_handle(root, from, DELETE, FILE_OPEN, FILE_NON_DIRECTORY_FILE, HC_SHARE, &source);
  if (rc) { free(leaf); return rc; }
  size_t bytes = wcslen(leaf) * sizeof(*leaf);
  size_t len = offsetof(FILE_RENAME_INFORMATION, FileName) + bytes;
  FILE_RENAME_INFORMATION *info = calloc(1, len < sizeof(*info) ? sizeof(*info) : len);
  if (!info) { rc = -ENOMEM; goto done; }
  info->ReplaceIfExists = TRUE;
  info->RootDirectory = root;
  info->FileNameLength = (ULONG)bytes;
  memcpy(info->FileName, leaf, bytes);
  IO_STATUS_BLOCK status;
  NTSTATUS nt = NtSetInformationFile(source, &status, info, (ULONG)(len < sizeof(*info) ? sizeof(*info) : len),
                                     FileRenameInformation);
  rc = nt >= 0 ? 0 : -hc_win_errno(RtlNtStatusToDosError(nt));
done:
  CloseHandle(source);
  free(info);
  free(leaf);
  return rc;
}

char *hc_fs_read_at(int root_fd, const char *rel, int64_t offset, int32_t length, int32_t *out_len, int64_t *out_total) {
  if (out_len) *out_len = 0;
  HANDLE h;
  if (!rel || !*rel || offset < 0 || length < 0 ||
      hc_walk(root_fd, rel, GENERIC_READ, FILE_OPEN, FILE_NON_DIRECTORY_FILE, HC_SHARE, &h)) return NULL;
  char *buf = hc_win_read(h, offset, length, out_len, out_total, NULL);
  CloseHandle(h);
  return buf;
}

int64_t hc_fs_write_at(int root_fd, const char *rel, int64_t offset, const char *data,
                       int32_t len, int create_flag, int truncate_flag) {
  if (!rel || !*rel || offset < 0 || len < 0 || offset > INT64_MAX - len) return -EINVAL;
  HANDLE h;
  int rc = hc_walk(root_fd, rel, GENERIC_READ | GENERIC_WRITE, create_flag ? FILE_OPEN_IF : FILE_OPEN,
                   FILE_NON_DIRECTORY_FILE, HC_SHARE, &h);
  if (rc) return rc;
  int64_t size = 0;
  rc = hc_win_write(h, offset, data, len, truncate_flag, &size);
  CloseHandle(h);
  return rc ? rc : size;
}

char *hc_fs_list(int root_fd, const char *rel, int32_t *out_len) {
  if (out_len) *out_len = 0;
  HANDLE h;
  if (hc_walk(root_fd, rel ? rel : "", FILE_LIST_DIRECTORY, FILE_OPEN, FILE_DIRECTORY_FILE, HC_DIR_SHARE, &h))
    return NULL;
  union { FILE_ID_BOTH_DIR_INFO align; unsigned char bytes[16384]; } batch;
  size_t cap = 512, used = 0;
  char *out = malloc(cap);
  while (out && GetFileInformationByHandleEx(h, FileIdBothDirectoryInfo, batch.bytes, sizeof(batch.bytes))) {
    FILE_ID_BOTH_DIR_INFO *entry = (FILE_ID_BOTH_DIR_INFO *)batch.bytes;
    for (;;) {
      size_t units = entry->FileNameLength / sizeof(wchar_t);
      if (units > 0 && units <= 255) {
        wchar_t wide[256];
        memcpy(wide, entry->FileName, units * sizeof(*wide));
        wide[units] = 0;
        int visible = wcscmp(wide, L".") && wcscmp(wide, L"..");
        if (visible && (entry->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
          HANDLE item;
          visible = hc_open_child(h, wide, FILE_READ_ATTRIBUTES, FILE_OPEN, 0, HC_SHARE, &item) == 0;
          if (visible) CloseHandle(item);
        }
        if (visible) {
          char *name = hc_win_utf8(wide, NULL);
          char line[1100];
          BOOL dir = (entry->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
          int n = name ? snprintf(line, sizeof(line), "%c\t%lld\t%s\n", dir ? 'D' : 'F',
                                  dir ? 0LL : (long long)entry->EndOfFile.QuadPart, name) : -1;
          free(name);
          if (n <= 0 || n >= (int)sizeof(line) || used + (size_t)n + 1 > INT32_MAX) goto fail;
          if (used + (size_t)n + 1 > cap) {
            cap = (used + (size_t)n + 1) * 2;
            char *next = realloc(out, cap);
            if (!next) goto fail;
            out = next;
          }
          memcpy(out + used, line, (size_t)n);
          used += (size_t)n;
        }
      }
      if (!entry->NextEntryOffset) break;
      entry = (FILE_ID_BOTH_DIR_INFO *)((unsigned char *)entry + entry->NextEntryOffset);
    }
  }
  if (!out || GetLastError() != ERROR_NO_MORE_FILES) goto fail;
  CloseHandle(h);
  out[used] = '\0';
  if (out_len) *out_len = (int32_t)used;
  return out;
fail:
  CloseHandle(h);
  free(out);
  return NULL;
}
#else
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#ifdef __linux__
#include <sys/syscall.h>
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1U << 0)
#endif
#endif
#include <unistd.h>

static int64_t hc_stat_mtime_ms(const struct stat *st) {
#ifdef __APPLE__
  return (int64_t)st->st_mtimespec.tv_sec * 1000LL + (int64_t)(st->st_mtimespec.tv_nsec / 1000000L);
#else
  return (int64_t)st->st_mtim.tv_sec * 1000LL + (int64_t)(st->st_mtim.tv_nsec / 1000000L);
#endif
}

int hc_path_stat(const char *path, int follow, int64_t *out_size, int64_t *out_mtime_ms) {
  if (!path || path[0] == '\0') return -EINVAL;
  struct stat st;
  int rc = follow ? stat(path, &st) : lstat(path, &st);
  if (rc < 0) return -errno;
  if (out_size) *out_size = S_ISDIR(st.st_mode) ? 0 : (int64_t)st.st_size;
  if (out_mtime_ms) *out_mtime_ms = hc_stat_mtime_ms(&st);
  if (S_ISLNK(st.st_mode)) return 3;
  if (S_ISDIR(st.st_mode)) return 2;
  return 1;
}

// A folder's names, each ended by a NUL (a name may hold any other byte, a line break too).
char *hc_path_read_dir(const char *path, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (!path || path[0] == '\0') return NULL;
  DIR *d = opendir(path);
  if (!d) return NULL;
  size_t cap = 512, used = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) { closedir(d); return NULL; }
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    size_t n = strlen(ent->d_name);
    while (used + n + 2 > cap) {
      cap *= 2;
      char *nb = (char *)realloc(buf, cap);
      if (!nb) { free(buf); closedir(d); return NULL; }
      buf = nb;
    }
    memcpy(buf + used, ent->d_name, n);
    used += n;
    buf[used++] = '\0';
  }
  closedir(d);
  buf[used] = '\0';
  if (out_len) *out_len = (int32_t)used;
  return buf;
}

char *hc_path_read_range(const char *path, int64_t offset, int64_t length, int32_t *out_len, int64_t *out_total, int64_t *out_mtime_ms) {
  if (out_len) *out_len = 0;
  if (out_total) *out_total = 0;
  if (out_mtime_ms) *out_mtime_ms = 0;
  if (!path || offset < 0) return NULL;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) < 0 || S_ISDIR(st.st_mode)) { close(fd); return NULL; }
  if (out_total) *out_total = (int64_t)st.st_size;
  if (out_mtime_ms) *out_mtime_ms = hc_stat_mtime_ms(&st);
  int64_t avail = (int64_t)st.st_size - offset;
  if (avail < 0) avail = 0;
  int64_t want64 = (length < 0 || length > avail) ? avail : length;
  if (want64 > 64 * 1024 * 1024) want64 = 64 * 1024 * 1024;
  int32_t want = (int32_t)want64;
  char *buf = (char *)malloc((size_t)want + 1);
  if (!buf) { close(fd); return NULL; }
  int32_t got = 0;
  while (got < want) {
    ssize_t n = pread(fd, buf + got, (size_t)(want - got), (off_t)(offset + got));
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      break;
    }
    got += (int32_t)n;
  }
  buf[got] = '\0';
  close(fd);
  if (out_len) *out_len = got;
  return buf;
}

int hc_path_write_at(const char *path, int64_t offset, const char *data, int32_t len, int create_flag, int64_t *out_size) {
  if (!path || offset < 0 || len < 0) return -EINVAL;
  int flags = O_RDWR | O_NOFOLLOW | O_CLOEXEC | (create_flag == 2 ? (O_CREAT | O_EXCL) : (create_flag ? O_CREAT : 0));
  mode_t mode = (create_flag == 2) ? 0600 : 0644;
  int fd = open(path, flags, mode);
  if (fd < 0) return (errno == ELOOP) ? -1001 : -errno;
  struct stat st;
  if (fstat(fd, &st) < 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -1001;
  }
  int32_t done = 0;
  while (done < len) {
    ssize_t n = pwrite(fd, data + done, (size_t)(len - done), (off_t)(offset + done));
    if (n < 0) {
      if (errno == EINTR) continue;
      int e = -errno;
      close(fd);
      return e;
    }
    done += (int32_t)n;
  }
  if (fstat(fd, &st) == 0 && out_size) *out_size = (int64_t)st.st_size;
  close(fd);
  return 0;
}

int hc_path_write_atomic(const char *path, const char *data, int32_t len) {
  if (!path || len < 0) return -EINVAL;
  char tmp[PATH_MAX];
  int n = snprintf(tmp, sizeof(tmp), "%s.tmp.%ld.%d", path, (long)getpid(), rand());
  if (n <= 0 || (size_t)n >= sizeof(tmp)) return -ENAMETOOLONG;
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (fd < 0) return -errno;
  int32_t done = 0;
  while (done < len) {
    ssize_t w = write(fd, data + done, (size_t)(len - done));
    if (w < 0) {
      if (errno == EINTR) continue;
      int e = -errno;
      close(fd);
      unlink(tmp);
      return e;
    }
    done += (int32_t)w;
  }
  (void)fsync(fd);
  close(fd);
  if (rename(tmp, path) < 0) {
    int e = -errno;
    unlink(tmp);
    return e;
  }
  return 0;
}

int hc_path_rename(const char *src, const char *dst) {
  return (src && dst && rename(src, dst) == 0) ? 0 : -errno;
}

int hc_path_publish(const char *src, const char *dst, int replace) {
  if (!src || !dst) return -EINVAL;
  if (replace != 0) return hc_path_rename(src, dst);
#if defined(__APPLE__) && defined(RENAME_EXCL)
  if (renamex_np(src, dst, RENAME_EXCL) == 0) return 0;
  if (errno == EEXIST) return -17;
  if (errno != ENOTSUP && errno != EINVAL && errno != ENOSYS) return -errno;
#elif defined(__linux__) && defined(SYS_renameat2)
  if (syscall(SYS_renameat2, AT_FDCWD, src, AT_FDCWD, dst, RENAME_NOREPLACE) == 0) return 0;
  if (errno == EEXIST) return -17;
  if (errno != ENOSYS && errno != EINVAL && errno != EPERM && errno != EOPNOTSUPP) return -errno;
#endif
  struct stat st;
  if (lstat(src, &st) != 0) return -errno;
  if (S_ISREG(st.st_mode)) {
    if (link(src, dst) == 0) {
      if (unlink(src) != 0) {
        int e = errno;
        (void)unlink(dst);
        return -e;
      }
      return 0;
    }
    if (errno == EEXIST) return -17;
    if (errno != EXDEV && errno != EPERM && errno != ENOSYS && errno != ENOTSUP && errno != EINVAL) return -errno;
  }
  struct stat dst_st;
  if (lstat(dst, &dst_st) == 0) return -17;
  if (errno != ENOENT) return -errno;
  return hc_path_rename(src, dst);
}

int hc_path_unlink(const char *path) {
  return (path && unlink(path) == 0) ? 0 : -errno;
}

// 1 when `path` (not followed) is a folder of this user's alone: no link, owned by the effective user, nothing for
// group or others. The temporary files are everyone's.
int hc_path_private_dir(const char *path) {
  struct stat st;
  if (!path || lstat(path, &st) != 0) return 0;
  return S_ISDIR(st.st_mode) && st.st_uid == geteuid() && (st.st_mode & 077) == 0;
}

long long hc_euid(void) { return (long long)geteuid(); }

int hc_path_mkdir(const char *path, int mode) {
  return (path && mkdir(path, (mode_t)mode) == 0) ? 0 : -errno;
}

int hc_path_rmdir(const char *path) {
  return (path && rmdir(path) == 0) ? 0 : -errno;
}

int hc_path_finish_upload(const char *path, int64_t total) {
  if (!path) return -EINVAL;
  int fd = open(path, O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return -errno;
  struct stat st;
  int rc = 0;
  if (fstat(fd, &st) != 0) {
    rc = -errno;
  } else if (!S_ISREG(st.st_mode) || st.st_size < total) {
    rc = -EIO;
  } else if ((st.st_size != total && ftruncate(fd, (off_t)total) != 0) || fsync(fd) != 0) {
    rc = -errno;
  }
  close(fd);
  return rc;
}

char *hc_random_hex(int32_t nbytes, int32_t *out_len) {
  if (out_len) *out_len = 0;
  if (nbytes <= 0 || nbytes > 64) return NULL;
  unsigned char raw[64];
  int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  int32_t got = 0;
  while (got < nbytes) {
    ssize_t n = read(fd, raw + got, (size_t)(nbytes - got));
    if (n <= 0) { close(fd); return NULL; }
    got += (int32_t)n;
  }
  close(fd);
  static const char hex[] = "0123456789abcdef";
  char *out = (char *)malloc((size_t)(nbytes * 2) + 1);
  if (!out) return NULL;
  for (int32_t i = 0; i < nbytes; i++) {
    out[i * 2] = hex[(raw[i] >> 4) & 15];
    out[i * 2 + 1] = hex[raw[i] & 15];
  }
  out[nbytes * 2] = '\0';
  if (out_len) *out_len = nbytes * 2;
  return out;
}
#endif
