"""The machine and imported DLLs of a PE file (`machine:<hex>`, then one lower-case DLL a line): build.sh's check."""
import struct
import sys

d = open(sys.argv[1], "rb").read()
pe = struct.unpack_from("<I", d, 0x3C)[0]
if d[pe:pe + 4] != b"PE\0\0":
    sys.exit("not a PE")
machine, nsec = struct.unpack_from("<HH", d, pe + 4)
opt = pe + 24
optsz = struct.unpack_from("<H", d, pe + 20)[0]
dirs = opt + (112 if struct.unpack_from("<H", d, opt)[0] == 0x20B else 96)
secs = [struct.unpack_from("<8sIIII", d, opt + optsz + i * 40) for i in range(nsec)]


def at(rva):
    for _, vsz, va, rsz, raw in secs:
        if va <= rva < va + max(vsz, rsz):
            return rva - va + raw
    sys.exit("import table outside every section")


print("machine:%04x" % machine)
o = at(struct.unpack_from("<I", d, dirs + 8)[0])
while struct.unpack_from("<I", d, o + 12)[0]:
    n = at(struct.unpack_from("<I", d, o + 12)[0])
    print(d[n:d.index(b"\0", n)].decode().lower())
    o += 20
