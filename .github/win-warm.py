#!/usr/bin/env python3
"""Read ahead, in parallel, what a Windows job's build will read of GitHub's runner image.

The image's C: is filled lazily from remote storage: a file is slow the first time it is read (2-3 MB/s across many
small headers on most runners, 8-14 s for clang.exe to start; 200 MB/s and more once read), and a build reads its
compiler, headers and libraries one after another. Read with many threads in 8 MB pieces, at background I/O priority,
the same files take seconds, and the build then finds them read.

  python win-warm.py llvm LOG
      Visual Studio's LLVM programs (clang, lld-link, llvm-ar, llvm-nm, llvm-readobj): pion-ui.yml's jobs, as they
      start restoring their caches
  python win-warm.py deps ARCH CAS LOG
      every header pionc's restored CAS says its C and C++ were built from (`CAS/obj/cstub_dep_*.deps`), which a hit
      reads again to check them, then the first 4 MB of the MSVC, UCRT and Windows SDK libraries of ARCH (x64 or
      arm64) the app's link names: pion-ui.yml's jobs, once the CAS is restored
  python win-warm.py build ARCH CAS LOG
      llvm's and deps' together (actions/pion-ui, whose jobs start nothing before it)

It only reads (a file missing or unreadable is passed over) and adds what it read and how long it took to LOG, which
pion-ui.yml's jobs print at their end. Started in the background (`nohup ... &`), it never holds a step.
"""
import glob
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

PIECE = 8 << 20
THREADS = 32
# A library is read for its symbol index and the members a link takes, never whole: its first pieces alone (the index,
# and the small libraries whole), not the 30-70 MB of the C++ and C runtimes' archives.
LIBRARY_HEAD = 4 << 20

# What the app's link takes beyond the packages' [link] libraries (link-stillfail.sh, check-native-host.sh): the C and
# C++ runtimes clang's objects name by /DEFAULTLIB (clang links the static ones, as MSVC's /MT).
RUNTIME_LIBS = ["libcmt", "libcpmt", "libvcruntime", "libucrt", "oldnames", "uuid"]
# The packages' [link.windows] system libraries (stillfail_host, stillfail_host_ts, invar's host) and
# check-native-host.sh's: a library named here and not linked costs its read alone.
SYSTEM_LIBS = [
    "advapi32", "bcrypt", "crypt32", "d2d1", "d3d11", "d3dcompiler", "dwmapi", "dwrite", "dxgi", "gdi32", "kernel32",
    "mfplat", "mfreadwrite", "mfuuid", "ntdll", "ole32", "oleaut32", "runtimeobject", "shell32", "shlwapi", "taskschd",
    "uiautomationcore", "user32", "userenv", "webauthn", "windowscodecs", "winhttp", "ws2_32", "xinput",
]


def version_key(path):
    """A version directory's numbers as a tuple (14.52.37025, 10.0.26100.0), so 10 sorts after 9."""
    parts = []
    for part in os.path.basename(path).split("."):
        parts.append(int(part) if part.isdigit() else -1)
    return tuple(parts)


def newest(paths):
    return max(paths, key=version_key) if paths else None


def vs_root():
    # (the job's first step found it with vswhere: VS_LLVM_DIR is <vs>\VC\Tools\Llvm\x64\bin)
    llvm_dir = os.environ.get("VS_LLVM_DIR", "")
    if llvm_dir and os.path.isdir(llvm_dir):
        return os.path.normpath(os.path.join(llvm_dir, "..", "..", "..", "..", ".."))
    for base in (r"C:\Program Files\Microsoft Visual Studio", r"C:\Program Files (x86)\Microsoft Visual Studio"):
        hits = sorted(glob.glob(os.path.join(base, "*", "*", "VC", "Tools", "Llvm")))
        if hits:
            return os.path.dirname(os.path.dirname(os.path.dirname(hits[-1])))
    return None


def llvm():
    vs = vs_root()
    if not vs:
        return []
    bin_dir = os.path.join(vs, "VC", "Tools", "Llvm", "x64", "bin")
    return [os.path.join(bin_dir, n + ".exe") for n in ("clang", "lld-link", "llvm-ar", "llvm-nm", "llvm-readobj")]


def libraries(arch, kits_root=r"C:\Program Files (x86)\Windows Kits\10\Lib"):
    files, lib_dirs = [], []
    vs = vs_root()
    msvc = newest(glob.glob(os.path.join(vs, "VC", "Tools", "MSVC", "*"))) if vs else None
    if msvc:
        lib_dirs.append(os.path.join(msvc, "lib", arch))
    kits = newest(glob.glob(os.path.join(kits_root, "10.*")))
    if kits:
        lib_dirs += [os.path.join(kits, "um", arch), os.path.join(kits, "ucrt", arch)]
    for name in RUNTIME_LIBS + SYSTEM_LIBS:
        for d in lib_dirs:
            p = os.path.join(d, name + ".lib")
            if os.path.isfile(p):
                files.append(p)
                break
    return files


def headers(cas):
    seen = {}
    for dep in glob.glob(os.path.join(cas, "obj", "cstub_dep_*.deps")):
        try:
            with open(dep, encoding="utf-8", errors="replace") as f:
                lines = f.read().splitlines()
            n = int(lines[1])
        except (OSError, ValueError, IndexError):
            continue
        for p in lines[2:2 + n]:
            seen.setdefault(os.path.normcase(p), p)
    return list(seen.values())


def pieces(paths, head=None):
    """(path, offset, length) of every piece of the files, of their first `head` bytes alone where given."""
    jobs = []
    for p in paths:
        try:
            size = os.path.getsize(p)
        except OSError:
            continue
        if head is not None:
            size = min(size, head)
        jobs += [(p, off, min(PIECE, size - off)) for off in range(0, size, PIECE)]
    return jobs


def read_piece(job):
    path, off, length = job
    try:
        with open(path, "rb", buffering=0) as f:
            f.seek(off)
            got = 0
            while got < length:
                b = f.read(min(1 << 20, length - got))
                if not b:
                    break
                got += len(b)
            return got
    except OSError:
        return 0


def background():
    """Lowers this process to background I/O priority (PROCESS_MODE_BACKGROUND_BEGIN), so the job's own reads go
    first; False where that was refused or this is no Windows."""
    try:
        import ctypes
        k = ctypes.windll.kernel32
    except (AttributeError, ImportError, OSError):
        return False
    k.GetCurrentProcess.restype = ctypes.c_void_p
    k.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    k.SetPriorityClass.restype = ctypes.c_int
    return k.SetPriorityClass(k.GetCurrentProcess(), 0x00100000) != 0


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode == "llvm" and len(sys.argv) == 3:
        log = sys.argv[2]
    elif mode in ("build", "deps") and len(sys.argv) == 5 and sys.argv[2] in ("x64", "arm64"):
        arch, cas, log = sys.argv[2:]
    else:
        sys.exit(__doc__)
    # (before anything is read, the directories scanned too; never 32 threads at normal priority beside a restore)
    if not background():
        with open(log, "a", encoding="utf-8") as f:
            f.write("win-warm %s: background I/O priority refused, nothing read ahead\n" % mode)
        return
    t0 = time.time()
    exes = llvm() if mode in ("llvm", "build") else []
    hdrs = headers(cas) if mode != "llvm" else []
    libs = libraries(arch) if mode != "llvm" else []
    with ThreadPoolExecutor(THREADS) as ex:
        read = sum(ex.map(read_piece, pieces(exes + hdrs) + pieces(libs, LIBRARY_HEAD)))
    with open(log, "a", encoding="utf-8") as f:
        f.write("win-warm %s: %d LLVM programs, %d headers, %d libraries, %.0f MB read ahead in %.1f s\n"
                % (mode, len(exes), len(hdrs), len(libs), read / 1e6, time.time() - t0))


if __name__ == "__main__":
    main()
