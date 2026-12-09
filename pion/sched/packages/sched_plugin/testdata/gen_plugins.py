#!/usr/bin/env python3
"""Writes the hand-assembled schedule plugins `sched_plugin`'s tests and vectors load.

Each is a tiny `monoid-plugin-v1` module (the canonical exports over a bump allocator) whose
`monoid_plugin_invoke` answers an envelope with one item per candidate (it reads the batch's size
from the request's leading `{"count":N`) or misbehaves on purpose: loops forever, traps, reads out
of bounds, grows memory past the sandbox, imports what a schedule hook may not, keeps state from
one call to the next, reads the sign of a NaN, spends fuel starting up, or answers bytes no host should accept. They are made here, not by pionc, so each misbehaviour is
exactly the instruction it names and nothing a compiler adds. The real plugin the vectors run,
`sched_vn_affinity.wasm`, is pionc's build of `pion/plugin_sdk/examples/sched_vn_affinity` (its
hash is the one that example's manifest commits; `sched_plugin`'s tests hold the copy to it), and
`legacy_vn_affinity.wasm` with its manifest is that example as built for schedule protocol 1 (one object per
candidate), kept so the host is held to refusing it.

usage: gen_plugins.py [--check]     (--check: exit 1 when a committed file differs)
"""

import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

I32, I64 = 0x7F, 0x7E
OP_FILTER, OP_SCORE = 0x0101, 0x0102


def uleb(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def sleb(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if (n == 0 and not b & 0x40) or (n == -1 and b & 0x40):
            out.append(b)
            return bytes(out)
        out.append(b | 0x80)


def vec(items):
    return uleb(len(items)) + b"".join(items)


def name(s):
    b = s.encode()
    return uleb(len(b)) + b


def section(sid, body):
    return bytes([sid]) + uleb(len(body)) + body


def i32c(n):
    return b"\x41" + sleb(n)


def i64c(n):
    if n >= 1 << 63:
        n -= 1 << 64
    return b"\x42" + sleb(n)


def gget(i):
    return b"\x23" + uleb(i)


def gset(i):
    return b"\x24" + uleb(i)


def lget(i):
    return b"\x20" + uleb(i)


UNREACHABLE = b"\x00"
END = b"\x0b"

HEAP0 = 8192
INIT_AT = 512
DATA_AT = 1024


def packed(ptr, n):
    return (ptr << 32) | n


def memcpy(dst_local, src, n):
    """memory.copy(local dst, src, n)"""
    return lget(dst_local) + i32c(src) + i32c(n) + b"\xfc\x0a\x00\x00"


def build(answers, invoke_body=None, imports=(), abi=1, init=b'{"status":"done","data":null}', mem_min=1, start_loop=False, pre=b"", globals_extra=0, start=None, abi_pre=b"", init_pre=b""):
    """answers: {op: bytes | Rep}, the answer `monoid_plugin_invoke` gives for an op (else an error envelope).

    A `Rep` answer is built per call: its prefix, then its item once per candidate (comma-separated, `extra` more
    than the request's count), then its suffix. `pre` runs first on every invoke (it may patch the items); `start` is a start function's code, and `abi_pre` and
    `init_pre` run first in `monoid_plugin_abi` and `monoid_plugin_init`."""
    data = {INIT_AT: init}
    at = DATA_AT
    packs = {}
    reps = {}
    for op in sorted(answers):
        a = answers[op]
        if isinstance(a, Rep):
            locs = []
            for part in (a.prefix, a.item, a.suffix):
                data[at] = part
                locs.append((at, len(part)))
                at += (len(part) + 7) & ~7
            reps[op] = (locs, a.extra)
            continue
        data[at] = a
        packs[op] = packed(at, len(a))
        at += (len(a) + 7) & ~7
    other = b'{"status":"error","code":"unsupported_op","message":"no such op"}'
    data[at] = other
    other_pack = packed(at, len(other))
    assert at + len(other) < HEAP0

    types = [
        (b"", bytes([I32])),  # 0: () -> i32
        (bytes([I32]), bytes([I32])),  # 1: (i32) -> i32
        (bytes([I32]), b""),  # 2: (i32) -> ()
        (bytes([I32, I32]), bytes([I64])),  # 3: (i32, i32) -> i64
        (bytes([I32, I32, I32]), bytes([I64])),  # 4: (i32, i32, i32) -> i64
        (b"", b""),  # 5: () -> ()
    ]
    imp_types = []
    for (_m, _n, params, results) in imports:
        sig = (bytes(params), bytes(results))
        if sig not in types:
            types.append(sig)
        imp_types.append(types.index(sig))
    type_sec = vec([b"\x60" + vec([bytes([p]) for p in t[0]]) + vec([bytes([r]) for r in t[1]]) for t in types])
    imp_sec = vec([name(m) + name(n) + b"\x00" + uleb(t) for (m, n, _p, _r), t in zip(imports, imp_types)])
    ni = len(imports)

    # alloc(n): old = heap; heap = (heap + n + 7) & ~7; grow while heap > size; return old
    alloc = (
        b"\x01" + uleb(1) + bytes([I32])  # one local: old
        + gget(0) + b"\x21\x01"  # old = heap
        + gget(0) + lget(0) + b"\x6a" + i32c(7) + b"\x6a" + i32c(-8) + b"\x71" + gset(0)
        + b"\x02\x40\x03\x40"  # block loop
        + gget(0) + b"\x3f\x00" + i32c(16) + b"\x74" + b"\x4d" + b"\x0d\x01"  # heap <= size<<16 -> break
        + i32c(1) + b"\x40\x00" + i32c(-1) + b"\x46" + b"\x04\x40" + UNREACHABLE + END
        + b"\x0c\x00" + END + END
        + lget(1) + END
    )
    free = b"\x00" + END
    abi_body = b"\x00" + abi_pre + i32c(abi) + END
    init_body = b"\x00" + init_pre + i64c(packed(INIT_AT, len(init))) + END
    if invoke_body is None:
        # Fixed answers by op (heap back to HEAP0: the request is never read), or answers of the batch's size.
        chain = b""
        for op in sorted(packs):
            chain += lget(0) + i32c(op) + b"\x46" + b"\x04\x40" + i32c(HEAP0) + gset(0) + i64c(packs[op]) + b"\x0f" + END
        for op in sorted(reps):
            chain += lget(0) + i32c(op) + b"\x46" + b"\x04\x40" + rep_answer(reps[op], ni) + b"\x0f" + END
        # locals: 3 count, 4 i, 5 out, 6 w
        invoke_body = vec([b"\x04" + bytes([I32])]) + pre + chain + i32c(HEAP0) + gset(0) + i64c(other_pack) + END
    funcs = [(1, alloc), (2, free), (0, abi_body), (3, init_body), (4, invoke_body)]
    if start_loop:
        funcs.append((5, b"\x00\x03\x40\x0c\x00" + END + END))
    elif start is not None:
        funcs.append((5, b"\x00" + start + END))
    func_sec = vec([uleb(t) for t, _ in funcs])
    mem_sec = vec([b"\x00" + uleb(mem_min)])
    glob_sec = vec([bytes([I32, 1]) + i32c(HEAP0) + END] + [bytes([I32, 1]) + i32c(0) + END] * globals_extra)
    exports = [
        ("memory", 2, 0),
        ("pion_plugin_alloc", 0, ni + 0),
        ("pion_plugin_free", 0, ni + 1),
        ("monoid_plugin_abi", 0, ni + 2),
        ("monoid_plugin_init", 0, ni + 3),
        ("monoid_plugin_invoke", 0, ni + 4),
    ]
    exp_sec = vec([name(n) + bytes([k]) + uleb(i) for n, k, i in exports])
    code_sec = vec([uleb(len(body)) + body for _, body in funcs])
    data_sec = vec([b"\x00" + i32c(off) + END + uleb(len(d)) + d for off, d in sorted(data.items())])
    out = b"\x00asm\x01\x00\x00\x00" + section(1, type_sec)
    if imports:
        out += section(2, imp_sec)
    out += section(3, func_sec) + section(5, mem_sec) + section(6, glob_sec) + section(7, exp_sec)
    if start_loop or start is not None:
        out += section(8, uleb(ni + 5))
    out += section(10, code_sec) + section(11, data_sec)
    return out


class Rep:
    def __init__(self, prefix, item, suffix, extra=0):
        self.prefix, self.item, self.suffix, self.extra = prefix, item, suffix, extra


def rep_answer(rep, ni):
    """count = the digits after `{"count":` (9 bytes in); out = alloc(size); prefix, items, suffix; return (out, len)."""
    (pre, item, suf), extra = rep
    count = (
        i32c(0) + b"\x21\x03"  # count = 0
        + lget(1) + i32c(9) + b"\x6a" + b"\x21\x04"  # i = p + 9
        + b"\x02\x40\x03\x40"  # block loop
        + lget(4) + b"\x2d\x00\x00" + i32c(48) + b"\x6b" + b"\x21\x06"  # w = load8_u(i) - 48
        + lget(6) + i32c(9) + b"\x4b" + b"\x0d\x01"  # (unsigned) w > 9 -> break
        + lget(3) + i32c(10) + b"\x6c" + lget(6) + b"\x6a" + b"\x21\x03"  # count = count * 10 + w
        + lget(4) + i32c(1) + b"\x6a" + b"\x21\x04"  # i++
        + b"\x0c\x00" + END + END
    )
    if extra:
        count += lget(3) + i32c(extra) + b"\x6a" + b"\x21\x03"
    size = i32c(pre[1] + suf[1]) + lget(3) + i32c(item[1] + 1) + b"\x6c" + b"\x6a"
    body = (
        count
        + size + b"\x10" + uleb(ni + 0) + b"\x22\x05" + b"\x21\x06"  # out = w = alloc(size)
        + memcpy(6, pre[0], pre[1]) + lget(6) + i32c(pre[1]) + b"\x6a" + b"\x21\x06"
        + i32c(0) + b"\x21\x04"  # i = 0
        + b"\x02\x40\x03\x40"  # block loop
        + lget(4) + lget(3) + b"\x4e" + b"\x0d\x01"  # i >= count -> break
        + lget(4) + b"\x04\x40" + lget(6) + i32c(44) + b"\x3a\x00\x00" + lget(6) + i32c(1) + b"\x6a" + b"\x21\x06" + END
        + memcpy(6, item[0], item[1]) + lget(6) + i32c(item[1]) + b"\x6a" + b"\x21\x06"
        + lget(4) + i32c(1) + b"\x6a" + b"\x21\x04"
        + b"\x0c\x00" + END + END
        + memcpy(6, suf[0], suf[1]) + lget(6) + i32c(suf[1]) + b"\x6a" + b"\x21\x06"
        + lget(5) + b"\xad" + i64c(32) + b"\x86"  # (u64 out) << 32
        + lget(6) + lget(5) + b"\x6b" + b"\xad" + b"\x84"  # | (u64 (w - out))
    )
    return body


def done(data):
    return json.dumps({"status": "done", "data": data}, separators=(",", ":")).encode()


def compact(v):
    return json.dumps(v, separators=(",", ":")).encode()


def each(key, item, extra=0):
    """`{"status":"done","data":{key:[item, ...]}}`, one item per candidate (`extra` more)."""
    return Rep(b'{"status":"done","data":{"' + key.encode() + b'":[', item, b"]}}", extra)


KEEP = each("keep", b"true")
DENY = each("keep", b"false")


def score(delta, reason):
    return each("scores", compact({"delta": delta, "reason": reason}))


SCORES_PREFIX = b'{"status":"done","data":{"scores":['
# Where a lone `Rep` answer's item lands in memory (its prefix first, 8-aligned): a plugin may patch it.
SCORES_ITEM = DATA_AT + ((len(SCORES_PREFIX) + 7) & ~7)


def spin(n):
    """Counts global 1 down from n: 8 fuel a turn."""
    return (
        i32c(n) + gset(1)
        + b"\x02\x40\x03\x40"
        + gget(1) + b"\x45" + b"\x0d\x01"
        + gget(1) + i32c(1) + b"\x6b" + gset(1)
        + b"\x0c\x00" + END + END
    )


def invoke_then(prefix):
    """An invoke body that runs `prefix` (which may trap or loop) and then answers like `flat`."""
    return b"\x00" + i32c(HEAP0) + gset(0) + prefix + i64c(0) + END


def plugins():
    p = {}
    both = ["filter", "score"]
    p["flat_bonus"] = (["score"], {}, build({OP_SCORE: score(15, "flat-bonus")}))
    p["deny_all"] = (["filter"], {}, build({OP_FILTER: DENY}))
    p["keep_all"] = (["filter", "score"], {}, build({OP_FILTER: KEEP, OP_SCORE: score(-5, "keep-all-tax")}))
    p["loop"] = (both, {"fuelPerCall": 100000}, build({}, invoke_body=b"\x00\x03\x40\x0c\x00" + END + i64c(0) + END))
    # traps on filter only: the next score call after the reset answers normally
    trap_on_filter = lget(0) + i32c(OP_FILTER) + b"\x46" + b"\x04\x40" + UNREACHABLE + END
    p["trap_filter"] = (both, {}, build({OP_SCORE: score(7, "after-reset")}, pre=trap_on_filter))
    p["oob"] = (both, {}, build({}, invoke_body=invoke_then(i32c(-16) + b"\x28\x02\x00" + b"\x1a")))
    p["div_zero"] = (both, {}, build({}, invoke_body=invoke_then(i32c(1) + i32c(0) + b"\x6d" + b"\x1a")))
    # asks for 64 MiB more: the sandbox's memory.grow answers -1, and the plugin gives up as an allocator would
    grow = i32c(1024) + b"\x40\x00" + i32c(-1) + b"\x46" + b"\x04\x40" + UNREACHABLE + END
    p["grow"] = (both, {}, build({}, invoke_body=invoke_then(grow)))
    p["inf_score"] = (["score"], {}, build({OP_SCORE: each("scores", b'{"delta":1e999,"reason":"inf"}')}))
    p["float_score"] = (["score"], {}, build({OP_SCORE: each("scores", b'{"delta":0.5,"reason":"half"}')}))
    p["nan_text"] = (["score"], {}, build({OP_SCORE: b'{"status":"done","data":{"scores":[{"delta":NaN,"reason":"nan"}]}}'}))
    p["no_reason"] = (["score"], {}, build({OP_SCORE: each("scores", b'{"delta":4}')}))
    p["number_reason"] = (["score"], {}, build({OP_SCORE: each("scores", b'{"delta":4,"reason":7}')}))
    p["object_reason"] = (["score"], {}, build({OP_SCORE: each("scores", b'{"delta":4,"reason":{"a":1}}')}))
    p["malformed"] = (both, {}, build({OP_FILTER: b'{"status":"done","data":{"keep":[tru', OP_SCORE: b'{"status":"done","data":{"scores":[{"delta":'}))
    p["wrong_count"] = (both, {}, build({OP_FILTER: each("keep", b"true", extra=1), OP_SCORE: done({"scores": []})}))
    p["error_status"] = (both, {}, build({OP_FILTER: b'{"status":"error","code":"boom","message":"no"}', OP_SCORE: b'{"status":"error","code":"boom","message":"no"}'}))
    p["pending"] = (both, {}, build({OP_FILTER: b'{"status":"pending","effects":[{"id":1,"kind":"kv_get","key":"k"}],"state":"s"}'}))
    # answers (ptr 0, 2 MiB): over the envelope's 1 MiB before a byte is read
    p["huge"] = (both, {}, build({}, invoke_body=b"\x00" + i64c(packed(0, 2 * 1024 * 1024)) + END))
    # answers a pointer past linear memory
    p["wild_answer"] = (both, {}, build({}, invoke_body=b"\x00" + i64c(packed(0x7FFF0000, 64)) + END))
    log_call = i32c(0) + i32c(DATA_AT) + i32c(4) + b"\x10\x00"
    log_imp = [("monoid", "log", [I32, I32, I32], [])]
    p["log"] = (["score"], {}, build({OP_SCORE: score(3, "logged")}, pre=log_call, imports=log_imp))
    # logs the request it is handed (its first 1024 bytes, the most a line may be): what a plugin reads of a batch and of
    # the handshake beside it (`hostApi`, `capabilities`)
    echo_req = i32c(0) + lget(1) + lget(2) + i32c(1024) + lget(2) + i32c(1024) + b"\x49" + b"\x1b" + b"\x10\x00"
    p["echo"] = (["filter"], {}, build({OP_FILTER: KEEP}, pre=echo_req, imports=log_imp))
    # logs 40 lines a call: the host keeps 32 a decision and copies none past them
    log_many = b"".join([log_call] * 40)
    p["log_flood"] = (["score"], {}, build({OP_SCORE: score(3, "logged")}, pre=log_many, imports=log_imp))
    # keeps a count of its calls (global 1) in the delta it answers: a plugin that kept state from one decision to
    # the next would answer another delta the second time
    counter_item = b'{"delta":0,"reason":"call-count"}'
    count_calls = gget(1) + i32c(1) + b"\x6a" + gset(1) + i32c(SCORES_ITEM + 9) + gget(1) + i32c(48) + b"\x6a" + b"\x3a\x00\x00"
    p["counter"] = (["score"], {}, build({OP_SCORE: Rep(SCORES_PREFIX, counter_item, b"]}}")}, pre=count_calls, globals_extra=1))
    # reads the sign bit of 0.0 / 0.0: 1 when the NaN is positive (the canonical one), 2 when it is negative (x86's)
    nan_item = b'{"delta":0,"reason":"nan-sign"}'
    nan_sign = (
        i32c(SCORES_ITEM + 9)
        + b"\x44" + (0).to_bytes(8, "little") + b"\x44" + (0).to_bytes(8, "little") + b"\xa3"  # f64.div 0 0
        + b"\xbd" + i64c(63) + b"\x88" + b"\xa7"  # i32.wrap(i64.reinterpret >> 63 (unsigned))
        + i32c(49) + b"\x6a" + b"\x3a\x00\x00"  # '1' + sign
    )
    p["nan_sign"] = (["score"], {}, build({OP_SCORE: Rep(SCORES_PREFIX, nan_item, b"]}}")}, pre=nan_sign))
    # spends about 6M fuel a call, more than the 5M a client once allowed, then answers
    p["heavy"] = (["score"], {"fuelPerCall": 10000000}, build({OP_SCORE: score(9, "heavy")}, pre=spin(750000), globals_extra=1))
    # loops on the protocol's most fuel a call: two of them spend a decision's fuel
    loop_body = b"\x00\x03\x40\x0c\x00" + END + i64c(0) + END
    p["loop_max"] = (both, {"fuelPerCall": 10000000}, build({}, invoke_body=loop_body))
    p["loop_max_b"] = (both, {"fuelPerCall": 10000000}, build({}, invoke_body=loop_body))
    # the same loop under an id that sorts before every other plugin's: it is asked first and spends its own share
    p["a_loop"] = (both, {"fuelPerCall": 10000000}, build({}, invoke_body=loop_body), {"id": "a.loop"})
    # spends about 2M fuel in its start function, 1M in monoid_plugin_abi and 4M in monoid_plugin_init, then traps on
    # every call: each restart costs about 7M of its fuel, all three parts charged
    p["slow_restart"] = (both, {"fuelPerCall": 10000000}, build({}, invoke_body=invoke_then(UNREACHABLE), start=spin(250000), abi_pre=spin(125000), init_pre=spin(500000), globals_extra=1))
    # a schedule filter that also offers a tool: this host serves only its schedule hook
    p["mixed"] = (["filter"], {}, build({OP_FILTER: KEEP}), {"contributes": {"tools": [{"name": "calc", "description": "Adds numbers."}]}})
    p["bad_abi"] = (both, {}, build({OP_FILTER: KEEP}, abi=2))
    p["init_fails"] = (both, {}, build({OP_FILTER: KEEP}, init=b'{"status":"error","code":"bad_config","message":"no"}'))
    p["start_loop"] = (both, {"fuelPerCall": 100000}, build({OP_FILTER: KEEP}, start_loop=True))
    p["big_memory"] = (both, {}, build({OP_FILTER: KEEP}, mem_min=65))
    for key, mod, nm, params, results in [
        ("imp_http", "monoid", "http_request", [I32, I32], [I32]),
        ("imp_kv", "monoid", "kv_get", [I32, I32, I32], [I32]),
        ("imp_secret", "monoid", "secret_get", [I32, I32], [I32]),
        ("imp_now", "monoid", "now_ms", [], [I64]),
        ("imp_random", "monoid", "random_bytes", [I32, I32], [I32]),
        ("imp_sha", "monoid", "crypto_sha256", [I32, I32, I32], [I32]),
        ("imp_pion_rt", "pion_rt", "pion_double_to_str", [I64], [I32]),
        ("imp_env", "env", "abort", [I32], []),
    ]:
        p[key] = (both, {}, build({OP_FILTER: KEEP}, imports=[(mod, nm, params, results)]))
    return p


def manifest(key, hooks, limits, wasm, more=None):
    more = more or {}
    m = {
        "schema": 1,
        "id": more.get("id", "test.sched." + key.replace("_", "-")),
        "version": "0.1.0",
        "name": "Test " + key,
        "summary": "A hand-assembled schedule plugin for sched_plugin's tests.",
        "abi": "monoid-plugin-v1",
        "wasm": {"file": key + ".wasm", "sha256": hashlib.sha256(wasm).hexdigest(), "profile": "core1+bulk+signext"},
        "contributes": dict({"sched": {"hooks": hooks, "protocol": 2}}, **more.get("contributes", {})),
        "limits": dict({"maxMemoryPages": 64, "fuelPerCall": 2000000}, **limits),
    }
    return (json.dumps(m, indent=2) + "\n").encode()


def main():
    check = "--check" in sys.argv[1:]
    stale = []
    for key, spec in sorted(plugins().items()):
        hooks, limits, wasm = spec[:3]
        more = spec[3] if len(spec) > 3 else None
        for fname, data in [(key + ".wasm", wasm), (key + ".manifest.json", manifest(key, hooks, limits, wasm, more))]:
            path = os.path.join(HERE, fname)
            have = open(path, "rb").read() if os.path.exists(path) else None
            if have != data:
                if check:
                    stale.append(fname)
                else:
                    with open(path, "wb") as f:
                        f.write(data)
    if stale:
        sys.exit("gen_plugins.py: out of date (run it): " + ", ".join(stale))


if __name__ == "__main__":
    main()
