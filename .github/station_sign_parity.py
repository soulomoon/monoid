#!/usr/bin/env python3
"""What workflows/station-sign-parity.yml checks on a Mac: the station's darwin parts as rcodesign signed them
(.github/sign_rcodesign.py) against the same parts of the released beta (codesign, .github/sign-station.sh), part by
part. A Markdown table on stdout; exit 1 on any difference, and on any read that fails or says nothing.

    station_sign_parity.py NEW_STILLFAIL_DIR SHIPPED_STILLFAIL_DIR [--control]

Compared, every one of them read from codesign's own output on each side (a read exiting non-zero, or missing a field
it must say, fails the part):
- `codesign -dvvv` (stderr): Identifier, Format, the CodeDirectory's version, flags, special slots and location, Hash
  type, Hash choices, every Authority in order, TeamIdentifier, Info.plist, Runtime, Timestamp, Sealed Resources,
  Internal requirements count. Both must be AFK's Developer ID: team TEAM, leaf AUTHORITY.
- The certificate chain (`--extract-certificates`): three certificates, each one's SHA-256, leaf first, equal.
- The designated requirement (`-d -r-`, stdout): one line, equal.
- The entitlements (`-d --entitlements - --xml`, stdout): parsed, equal (none here, as shipped).
- `--verify --strict --deep` on both sides.
Not compared, as they differ by design: the CDHash, the CodeDirectory's size and page count (rcodesign hashes 4 KB
pages, codesign 16 KB), the signature's size and time.
The Helper's seal (Contents/_CodeSignature/CodeResources): its rules and rules2, and every file it seals with all it
says of it (a nested Mach-O's requirement compiled by csreq, as the two tools write its text differently), equal; their
hashes are not, as Contents/Resources/stillfail-duo-hid is the one part signed differently: ad hoc in the beta
(codesign leaves it so, flags 0x20002: adhoc, linker-signed), AFK's here (rcodesign signs it, flags 0x0: none), under the
same identifier, by the chain the other parts carry, with no entitlements, each side verifying (--strict) as what it is. --control (the beta against a copy of itself, the
workflow's check of this check) holds it to the beta's own: ad hoc on both sides.
"""
import hashlib
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile

TEAM = 'D9AAN3VJK8'
AUTHORITY = f'Developer ID Application: AFK AI, Inc. ({TEAM})'
HELPER = 'station/still.fail Helper.app'
DUO = f'{HELPER}/Contents/Resources/stillfail-duo-hid'
PARTS = ['mesh/target/release/stillfail-station', 'station/stillfail-runner', 'station/mesh.node',
         'rescue/stillfail-rescue', 'station/stillfail-station-pion', 'station/stillfail-cli',
         f'{HELPER}/Contents/MacOS/agent-desktop', f'{HELPER}/Contents/MacOS/agent-desktop-macos-helper', HELPER]
FIELDS = ('Identifier', 'Format', 'Hash type', 'Hash choices', 'Authority', 'TeamIdentifier', 'Info.plist', 'Runtime',
          'Timestamp', 'Sealed Resources', 'Internal requirements count')


class Unread(Exception):
    pass


def codesign(*args):
    """codesign's exit code, stdout and stderr, apart."""
    got = subprocess.run(['codesign', *args], capture_output=True, text=True)
    return got.returncode, got.stdout, got.stderr


def fields(path):
    """-dvvv's lines that say what a signature is; the CodeDirectory's without its size and page count."""
    code, _, said = codesign('-dvvv', str(path))
    if code:
        raise Unread(f'-dvvv exited {code}')
    lines = []
    for line in said.splitlines():
        if line.startswith('CodeDirectory '):
            cd = re.fullmatch(r'CodeDirectory v=(\w+) size=\d+ flags=(0x[0-9a-f]+)\([^)]*\) hashes=\d+\+(\d+) '
                              r'location=(\w+)', line)
            if not cd:
                raise Unread(f'a CodeDirectory line not as known: {line}')
            lines.append(f'CodeDirectory v={cd[1]} flags={cd[2]} special slots={cd[3]} location={cd[4]}')
        elif line.startswith(tuple(f'{f}=' for f in FIELDS)) or line.startswith('Sealed Resources '):
            lines.append(line)
    for must in ('Identifier=', 'Format=', 'CodeDirectory v=', 'Hash type=', 'TeamIdentifier='):
        if not any(l.startswith(must) for l in lines):
            raise Unread(f'-dvvv says no {must}')
    return lines


def chain(path):
    """The SHA-256 of each certificate of its signature, leaf first."""
    with tempfile.TemporaryDirectory() as d:
        code, _, _ = codesign('-d', f'--extract-certificates={d}/c.', str(path))
        if code:
            raise Unread(f'--extract-certificates exited {code}')
        found = sorted(Path(d).glob('c.*'), key=lambda p: int(p.suffix[1:]))
        return [hashlib.sha256(p.read_bytes()).hexdigest() for p in found]


def requirement(path):
    code, said, _ = codesign('-d', '-r-', str(path))
    lines = [l for l in said.splitlines() if l.startswith('designated =>')]
    if code or len(lines) != 1:
        raise Unread(f'-r- exited {code} with {len(lines)} designated requirements')
    return lines[0]


def entitlements(path):
    code, said, _ = codesign('-d', '--entitlements', '-', '--xml', str(path))
    if code:
        raise Unread(f'--entitlements exited {code}')
    try:
        return plistlib.loads(said.encode()) if said.strip() else {}
    except plistlib.InvalidFileException as e:
        raise Unread(f'entitlements not a plist: {e}')


def verifies(path, deep=True):
    return codesign('--verify', '--strict', *(['--deep'] if deep else []), str(path))[0] == 0


def afk(lines, chain_):
    """Whether -dvvv says AFK's Developer ID and its team, by a chain of three certificates."""
    authorities = [l for l in lines if l.startswith('Authority=')]
    return f'TeamIdentifier={TEAM}' in lines and authorities[:1] == [f'Authority={AUTHORITY}'] and len(chain_) == 3


def adhoc(path):
    code, _, said = codesign('-dv', str(path))
    if code:
        raise Unread(f'-dv exited {code}')
    return 'Signature=adhoc' in said.splitlines()


def compiled(text):
    """A requirement's text as csreq compiles it: rcodesign writes it with parentheses, codesign without."""
    with tempfile.TemporaryDirectory() as d:
        if subprocess.run(['csreq', '-r', f'={text}', '-b', f'{d}/r'], capture_output=True).returncode:
            raise Unread(f'a sealed requirement csreq cannot read: {text}')
        return Path(f'{d}/r').read_bytes().hex()


def seal(root):
    """The Helper's seal without its files' hashes: its rules, and each file it seals with all it says of it but its
    hashes (a nested Mach-O's requirement, compiled)."""
    try:
        with open(root / HELPER / 'Contents/_CodeSignature/CodeResources', 'rb') as f:
            plist = plistlib.load(f)
    except (OSError, plistlib.InvalidFileException) as e:
        raise Unread(f'its CodeResources: {e}')

    def entry(value):
        if not isinstance(value, dict):
            return 'hash'
        kept = {k: v for k, v in value.items() if k not in ('hash', 'hash2', 'cdhash')}
        if 'requirement' in kept:
            kept['requirement'] = compiled(kept['requirement'])
        return kept
    return {'rules': plist.get('rules'), 'rules2': plist.get('rules2'),
            **{k: {name: entry(v) for name, v in plist.get(k, {}).items()} for k in ('files', 'files2')}}


def main(new, shipped, control=False):
    new, shipped = Path(new), Path(shipped)
    bad, afk_chain = [], None
    print('| part | -dvvv fields | certificate chain | requirement | entitlements | verify, new / beta |')
    print('|---|---|---|---|---|---|')
    for part in PARTS:
        name = part.split('/')[-1]
        try:
            fn, fs = fields(new / part), fields(shipped / part)
            cn, cs = chain(new / part), chain(shipped / part)
            rn, rs = requirement(new / part), requirement(shipped / part)
            en, es = entitlements(new / part), entitlements(shipped / part)
        except Unread as e:
            print(f'| `{name}` | UNREAD: {e} | | | | |')
            bad.append(part)
            continue
        vn, vs = verifies(new / part), verifies(shipped / part)
        row = ['equal' if fn == fs else 'DIFFERS: ' + ' '.join(sorted(set(fn) ^ set(fs))),
               'equal, AFK' if cn == cs and afk(fn, cn) and afk(fs, cs) else 'DIFFERS or not AFK',
               'equal' if rn == rs else 'DIFFERS', 'equal' if en == es else 'DIFFERS',
               f'{"ok" if vn else "FAILS"} / {"ok" if vs else "FAILS"}']
        if any(c.startswith('DIFFERS') for c in row[:4]) or not (vn and vs):
            bad.append(part)
        elif afk_chain is None:
            afk_chain = cn
        print(f'| `{name}` | ' + ' | '.join(row) + ' |')
    try:
        seal_ok = bool(seal(new) == seal(shipped) and seal(new)['files2'])
        said = 'equal' if seal_ok else 'DIFFERS'
    except Unread as e:
        seal_ok, said = False, f'UNREAD: {e}'
    print(f'\nThe Helper\'s seal (rules, rules2, the names it seals): {said}')
    if not seal_ok:
        bad.append('the Helper\'s seal')
    try:
        dn, ds = fields(new / DUO), fields(shipped / DUO)
        ident = [l for l in dn if l.startswith('Identifier=')]
        flags = lambda lines: [re.search(r' flags=(0x[0-9a-f]+)', l)[1] for l in lines if l.startswith('CodeDirectory ')]
        both = (ident == [l for l in ds if l.startswith('Identifier=')]
                and entitlements(new / DUO) == {} == entitlements(shipped / DUO)
                and adhoc(shipped / DUO) and verifies(new / DUO, deep=False) and verifies(shipped / DUO, deep=False))
        if control:
            duo_ok = both and adhoc(new / DUO) and dn == ds
        else:
            # (the beta's as its linker signed it, adhoc and linker-signed, 0x20002; here a Developer ID signature's
            # own, none: no hardened runtime or other flag)
            duo_ok = (both and flags(ds) == ['0x20002'] and flags(dn) == ['0x0'] and not adhoc(new / DUO)
                      and afk_chain is not None and afk(dn, chain(new / DUO)) and chain(new / DUO) == afk_chain)
        said = f'{" ".join(ident)}: {"as it must be" if duo_ok else "NOT as it must be"}'
    except Unread as e:
        duo_ok, said = False, f'UNREAD: {e}'
    here = 'ad hoc too' if control else "AFK's"
    print(f'`stillfail-duo-hid` (beta ad hoc, here {here}): {said}')
    if not duo_ok:
        bad.append('stillfail-duo-hid')
    if bad:
        print(f'\nDiffers or unread: {", ".join(bad)}')
        sys.exit(1)


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a != '--control']
    main(args[0], args[1], control='--control' in sys.argv[1:])
