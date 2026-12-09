#!/usr/bin/env python3
"""Converts official WebAssembly spec tests (.wast) into the compact bundles
`packages/wasm_vm/src/spec_test.pion` replays (no text parser in the VM).

Usage: wast2bundle.py <wasm-tools> <out-dir> <name=path.wast>...
Each .wast goes through `wasm-tools json-from-wast`; binary modules are embedded,
text-only ones (`module quote`, text-format malformed checks) are recorded as
skipped since the VM reads binaries only.

Bundle format (little-endian): b"WVMSPEC1", then commands:
  u8 kind, u32 line, payload
  1 module      str name, blob wasm
  2 register    str as, str module
  3 return      action, u32 n, value*
  4 trap        action, str text
  5 exhaustion  action, str text
  6 invalid     blob wasm, str text
  7 malformed   blob wasm, str text
  8 unlinkable  blob wasm, str text
  9 uninstantiable blob wasm, str text
  10 action     action
  12 skipped    str reason
action: u8 0 invoke / 1 get, str module, str field, u32 n, value*
value:  u8 tag (0 i32, 1 i64, 2 f32, 3 f64, 4 f32 nan:canonical, 5 f32 nan:arithmetic,
        6 f64 nan:canonical, 7 f64 nan:arithmetic), u64 bits
"""
import json, os, struct, subprocess, sys, tempfile

def u8(v): return struct.pack('<B', v)
def u32(v): return struct.pack('<I', v)
def u64(v): return struct.pack('<Q', v & 0xffffffffffffffff)
def sstr(s): b = s.encode(); return u32(len(b)) + b
def blob(b): return u32(len(b)) + b

TAGS = {'i32': 0, 'i64': 1, 'f32': 2, 'f64': 3}

def value(v):
    t = v['type']
    if t not in TAGS:
        raise ValueError('unsupported value type ' + t)
    val = v['value']
    if isinstance(val, str) and val.startswith('nan:'):
        kind = val[4:]
        tag = {('f32', 'canonical'): 4, ('f32', 'arithmetic'): 5, ('f64', 'canonical'): 6, ('f64', 'arithmetic'): 7}[(t, kind)]
        return u8(tag) + u64(0)
    return u8(TAGS[t]) + u64(int(val))

def action(a):
    kind = 0 if a['type'] == 'invoke' else 1
    out = u8(kind) + sstr(a.get('module', '')) + sstr(a['field'])
    args = a.get('args', [])
    out += u32(len(args)) + b''.join(value(x) for x in args)
    return out

def main():
    tool, out_dir = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    for spec in sys.argv[3:]:
        name, path = spec.split('=', 1)
        with tempfile.TemporaryDirectory() as tmp:
            js = os.path.join(tmp, 'x.json')
            subprocess.run([tool, 'json-from-wast', path, '-o', js, '--wasm-dir', tmp], check=True)
            d = json.load(open(js))
            buf = bytearray(b'WVMSPEC1')
            for c in d['commands']:
                t = c['type']
                line = c['line']
                def mod_bytes():
                    if c.get('module_type', 'binary') != 'binary':
                        return None
                    return open(os.path.join(tmp, c['filename']), 'rb').read()
                try:
                    if t == 'module':
                        b = mod_bytes()
                        if b is None:
                            buf += u8(12) + u32(line) + sstr('text module'); continue
                        buf += u8(1) + u32(line) + sstr(c.get('name', '')) + blob(b)
                    elif t == 'register':
                        buf += u8(2) + u32(line) + sstr(c['as']) + sstr(c.get('name', ''))
                    elif t == 'assert_return':
                        exp = c['expected']
                        buf += u8(3) + u32(line) + action(c['action']) + u32(len(exp)) + b''.join(value(x) for x in exp)
                    elif t in ('assert_trap', 'assert_exhaustion') and 'action' in c:
                        buf += u8(4 if t == 'assert_trap' else 5) + u32(line) + action(c['action']) + sstr(c['text'])
                    elif t == 'assert_trap':
                        b = mod_bytes()
                        buf += u8(9) + u32(line) + blob(b) + sstr(c['text'])
                    elif t in ('assert_invalid', 'assert_malformed', 'assert_unlinkable', 'assert_uninstantiable'):
                        b = mod_bytes()
                        if b is None:
                            buf += u8(12) + u32(line) + sstr(t + ' (text format)'); continue
                        k = {'assert_invalid': 6, 'assert_malformed': 7, 'assert_unlinkable': 8, 'assert_uninstantiable': 9}[t]
                        buf += u8(k) + u32(line) + blob(b) + sstr(c['text'])
                    elif t == 'action':
                        buf += u8(10) + u32(line) + action(c['action'])
                    else:
                        buf += u8(12) + u32(line) + sstr('unsupported command ' + t)
                except ValueError as e:
                    buf += u8(12) + u32(line) + sstr(str(e))
            open(os.path.join(out_dir, name + '.bin'), 'wb').write(bytes(buf))

main()
