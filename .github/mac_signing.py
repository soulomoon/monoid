#!/usr/bin/env python3
"""still.fail's macOS signing on the organization's Mac: the identity (AFK's Developer ID, `identity` below) and
Apple's notary service at hand, for the Mac app (.github/release-desktop.py, pion/app/scripts/beta.sh) and the
station's native parts (.github/sign-station.sh).

The keychain is AFK's (cue.surf's), the one AFK-surf/Cue signs and notarizes its apps with: its Developer ID
Application identity and its notarytool profile (Apple ID and app-specific password), in production's
MACOS_DEVELOPER_ID_KEYCHAIN_B64_1 and _2 (the file's base64 in two halves: one secret holds 48 KB at most), opened with
KEYCHAIN_PASSWORD_AFK (both copied from Cue's; a rotation there is copied again). A copy of it is put on the user's
search list for the command and taken off after (the list restored, the copy deleted), under the lock macos-ci's signing
jobs share: they run beside each other on its one search list.
Without the keychain's secrets (a maintainer's own Mac), nothing is set up: the login keychain has the identity.

    python3 .github/mac_signing.py run -- COMMAND…   COMMAND with MAC_SIGN_IDENTITY, STILLFAIL_SIGNING_KEYCHAIN and
                                                     STILLFAIL_NOTARY_PROFILE in its environment, the secrets not
    python3 .github/mac_signing.py notarize APP      APP (a signed .app) notarized and its ticket stapled to it
    python3 .github/mac_signing.py notarize APP --no-staple
                                                     notarized only: Gatekeeper asks Apple for its ticket as it
                                                     opens downloaded (the mbui app: below)
    python3 .github/mac_signing.py notarize APP --best-effort-staple
                                                     notarized (required), then stapled with retries (warns and
                                                     continues with online ticket lookup on CloudKit failure)
"""
import base64
import contextlib
import fcntl
import json
import re
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import time

root = Path(__file__).resolve().parents[1]
# AFK's Developer ID, named without its kind ("Developer ID Application:"): found() finds its full name.
identity = 'AFK AI, Inc. (D9AAN3VJK8)'
SECRETS = ('MACOS_DEVELOPER_ID_KEYCHAIN_B64_1', 'MACOS_DEVELOPER_ID_KEYCHAIN_B64_2', 'KEYCHAIN_PASSWORD_AFK')


def run(args, **kwargs):
    result = subprocess.run(args, **kwargs)
    if result.returncode:
        # (what it said, when kept to be read: notarytool's submit failed main's beta with nothing but its name, the
        # reason in the output kept for its verdict, run 41169187343)
        for said in (result.stdout, result.stderr):
            if said:
                print(said if isinstance(said, str) else said.decode(errors='replace'), file=sys.stderr, flush=True)
        raise SystemExit(f'mac_signing: failed: {" ".join(args[:2])} (exit {result.returncode})')
    return result


def found(keychain=None):
    """The signing identity's full name as the keychain (default the search list) has it ("Developer ID Application:
    …"), None when it is not there."""
    listing = subprocess.check_output(['security', 'find-identity', '-v', '-p', 'codesigning', *([keychain] if keychain else [])], text=True)
    for line in listing.splitlines():
        if '"' in line and identity in line:
            return line.split('"')[1]
    return None


def notary_profile(keychain):
    """The name notarytool's saved credentials go by in the keychain (notarytool store-credentials --keychain)."""
    dump = subprocess.run(['security', 'dump-keychain', keychain], capture_output=True, text=True, errors='replace').stdout
    prefix = 'com.apple.gke.notary.tool.saved-creds.'
    for line in dump.splitlines():
        if prefix in line:
            return line.split(prefix, 1)[1].split('"', 1)[0]
    return None


@contextlib.contextmanager
def keychain():
    """The signing keychain on the search list while inside: {'identity' (its full name), 'keychain', 'notary_profile'}
    (the last two None without its secrets). Leaves only with the identity found: nothing unsigned goes out."""
    halves = [os.environ.get(k, '') for k in SECRETS[:2]]
    password = os.environ.get('KEYCHAIN_PASSWORD_AFK', '')
    if not any(halves) and not password:
        name = found()
        if not name:
            raise SystemExit(f'mac_signing: {identity} is not in this Mac\'s keychains (CI: MACOS_DEVELOPER_ID_KEYCHAIN_B64_1 / _2 and KEYCHAIN_PASSWORD_AFK in production)')
        yield {'identity': name, 'keychain': None, 'notary_profile': None}
        return
    if not all(halves) or not password:
        raise SystemExit('mac_signing: MACOS_DEVELOPER_ID_KEYCHAIN_B64_1, _2 and KEYCHAIN_PASSWORD_AFK go together')
    lock = open(Path.home() / '.stillfail-mac-signing.lock', 'a')
    fcntl.flock(lock, fcntl.LOCK_EX)
    previous = shlex.split(subprocess.check_output(['security', 'list-keychains', '-d', 'user'], text=True))
    with tempfile.TemporaryDirectory(prefix='stillfail-signing-', dir=os.environ.get('RUNNER_TEMP')) as directory:
        path = str(Path(directory) / 'signing.keychain-db')
        Path(path).write_bytes(base64.b64decode(''.join(''.join(halves).split()), validate=True))
        Path(path).chmod(0o600)
        try:
            run(['security', 'unlock-keychain', '-p', password, path])
            run(['security', 'set-keychain-settings', '-lut', '21600', path])
            run(['security', 'list-keychains', '-d', 'user', '-s', path, *previous])
            name = found(path)
            if not name:
                raise SystemExit(f'mac_signing: {identity} is not in the signing keychain: nothing unsigned goes out')
            profile = notary_profile(path)
            if not profile:
                raise SystemExit('mac_signing: no notarytool profile in the signing keychain')
            yield {'identity': name, 'keychain': path, 'notary_profile': profile}
        finally:
            subprocess.run(['security', 'list-keychains', '-d', 'user', '-s', *previous], stdout=subprocess.DEVNULL)
            subprocess.run(['security', 'delete-keychain', path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def signing_env(opened, env=None):
    """env (default this process's) for a command signing in `opened`: the secrets left out."""
    env = {k: v for k, v in (env or os.environ).items() if k not in SECRETS}
    env['MAC_SIGN_IDENTITY'] = opened['identity']
    if opened['keychain']:
        env['STILLFAIL_SIGNING_KEYCHAIN'] = opened['keychain']
        env['STILLFAIL_NOTARY_PROFILE'] = opened['notary_profile']
    return env


# (Apple's notary service answers now and then with its own failure, which a later try does not meet: "HTTP status
# code: 500. Internal Server Error ... Please try again at a later time", main's desktop 134246107006 and
# 134251773444, 2026-11-17, the Mac's beta held at 0.1.9871 meanwhile. Tried again after these many seconds; a verdict,
# Invalid as well as Accepted, is never asked again)
SUBMIT_AGAIN_AFTER = (5, 12)


def submitted(args, wait=time.sleep, key='status', run_cmd=subprocess.run, until=None, clock=time.time):
    """notarytool submit's answer (its JSON, holding `key`: the verdict's status with --wait, the submission's id
    without), the command run again where it failed without one, after each of SUBMIT_AGAIN_AFTER's seconds; a failure
    with an answer, or the last, ends this process as `run` does. With `until` (epoch seconds) every try and wait between
    them ends by then: an upload not answered by then is reported as not finished and never sent again (Apple may have
    taken it; a second submission would be another)."""
    for again in (*SUBMIT_AGAIN_AFTER, None):
        left = None if until is None else until - clock()
        if left is not None and left < 1:
            raise SystemExit("mac_signing: the upload to Apple's notary did not finish in time (no submission id): the Mac beta is left for the next round")
        try:
            result = run_cmd(args, capture_output=True, text=True, timeout=left)
        except subprocess.TimeoutExpired:
            raise SystemExit(f"mac_signing: the upload to Apple's notary did not finish in time (no submission id after {int(left)} s): the Mac beta is left for the next round")
        try:
            verdict = json.loads(result.stdout)
        except ValueError:
            verdict = None
        if isinstance(verdict, dict) and verdict.get(key):
            return verdict
        if not result.returncode:
            raise SystemExit(f'mac_signing: notarytool submit said no verdict: {result.stdout!r}')
        for said in (result.stdout, result.stderr):
            if said:
                print(said, file=sys.stderr, flush=True)
        if again is None:
            raise SystemExit(f'mac_signing: failed: {" ".join(args[:3])} (exit {result.returncode}), {len(SUBMIT_AGAIN_AFTER) + 1} tries')
        if until is not None and clock() + again >= until:
            raise SystemExit(f"mac_signing: the upload to Apple's notary failed (exit {result.returncode}) with no time left to try again: the Mac beta is left for the next round")
        print(f'mac_signing: notarytool submit failed with no verdict (exit {result.returncode}): again in {again} s', file=sys.stderr, flush=True)
        wait(again)


# What Apple's notary says when it has decided; any other status (In Progress) is no verdict yet.
VERDICTS = ('Accepted', 'Invalid', 'Rejected')

# A failed ask's HTTP status, where notarytool says one: 5xx is Apple's service, asked again; 401 and 403 are our
# credentials or account, said at once. Only where it says none do its words for those decide (PERMANENT_WORDS).
HTTP_STATUS = re.compile(r'(?:HTTP status code|HTTP)[:\s]+(\d{3})\b', re.I)
PERMANENT_WORDS = re.compile(r'unable to authenticate|invalid credentials|unauthori[sz]ed|not authorized|forbidden|agreement', re.I)


def permanent(said):
    """Whether what a failed `notarytool wait` said is a refusal asking again cannot mend."""
    status = HTTP_STATUS.search(said)
    if status:
        return status.group(1) in ('401', '403')
    return bool(PERMANENT_WORDS.search(said))

# Between two asks for a verdict that failed (Apple's 5xx, a dropped connection), and how many asks in all without a
# deadline (stable.yml's, which waits as long as Apple takes: the first and five more after failures).
WAIT_AGAIN_AFTER = 10
WAIT_TRIES_UNBOUNDED = 6


def verdict_of(path, auth, until=None, run_cmd=subprocess.run, clock=time.time, wait=time.sleep):
    """Apple's verdict on `path`: submitted once (its id printed at once), then waited for, until `until` (epoch
    seconds; STILLFAIL_NOTARY_UNTIL, the job's end less what follows the verdict) at most. A wait that failed for
    Apple's or the network's sake is asked again for the same id while time is left; one refused for our credentials
    is said as that. Not decided by then: this process ends saying it was still waiting, and on which submission, never
    submitting again (the submission stays Apple's, its verdict asked for later by its id). Without `until`, waited for
    as long as Apple takes."""
    left_word = '' if until is None else ': the Mac beta is left for the next round'
    sent = submitted(['xcrun', 'notarytool', 'submit', path, *auth, '--output-format', 'json'], key='id',
                     run_cmd=run_cmd, until=until, clock=clock, wait=wait)
    sid = sent['id']
    began = clock()
    print(f'notarytool: submitted {sid} for {Path(path).name}', flush=True)
    ask = ['xcrun', 'notarytool', 'wait', sid, *auth, '--output-format', 'json']
    tries = 0
    while True:
        tries += 1
        left = None if until is None else int(until - clock())
        if left is not None and left < 1:
            took = int(clock() - began)
            print(f'notarytool: {sid} no verdict after {took} s', flush=True)
            raise SystemExit(f"mac_signing: Apple's notary has not answered for {sid} after {took} s{left_word}")
        try:
            result = run_cmd(ask + ([] if left is None else ['--timeout', f'{left}s']), capture_output=True, text=True,
                             timeout=left)
        except subprocess.TimeoutExpired:
            result = None
        verdict = {}
        if result is not None:
            try:
                verdict = json.loads(result.stdout)
            except ValueError:
                verdict = {}
        status = verdict.get('status') if isinstance(verdict, dict) else None
        # (an answer come after the deadline is no answer in time: what is left was the staple's and the hand-over's)
        if until is not None and clock() > until:
            took = int(clock() - began)
            print(f'notarytool: {sid} {status or "no verdict"} after {took} s, past the deadline', flush=True)
            raise SystemExit(f"mac_signing: Apple's notary has not answered for {sid} in time ({took} s){left_word}")
        if status in VERDICTS:
            print(f'notarytool: {sid} {status} after {int(clock() - began)} s', flush=True)
            return {**verdict, 'id': sid}
        said = '' if result is None else ' '.join(x.strip() for x in (result.stdout, result.stderr) if x and x.strip())
        if said:
            print(said, file=sys.stderr, flush=True)
        if result is not None and result.returncode and permanent(said):
            raise SystemExit(f"mac_signing: Apple's notary refused to say how {sid} went: {said[:300]}")
        failed = result is not None and result.returncode != 0 and not status
        more = (until is not None and until - clock() > WAIT_AGAIN_AFTER) or (until is None and tries < WAIT_TRIES_UNBOUNDED)
        if failed and more:
            print(f'notarytool: asking how {sid} went failed (exit {result.returncode}): again in {WAIT_AGAIN_AFTER} s', file=sys.stderr, flush=True)
            wait(WAIT_AGAIN_AFTER)
            continue
        took = int(clock() - began)
        print(f'notarytool: {sid} {status or "no verdict"} after {took} s', flush=True)
        raise SystemExit(f"mac_signing: Apple's notary has not answered for {sid} after {took} s{left_word}")


def refusal_log(sid, auth, until=None, run_cmd=subprocess.run, clock=time.time):
    """What Apple's notary says of a refused submission, printed, by the same deadline as the rest (none: as long as
    it takes); not got in time, it is said where to read it."""
    left = None if until is None else until - clock()
    if left is not None and left < 1:
        print(f'mac_signing: no time left to read the notary log: xcrun notarytool log {sid}', flush=True)
        return
    try:
        run_cmd(['xcrun', 'notarytool', 'log', sid, *auth], timeout=left)
    except subprocess.TimeoutExpired:
        print(f'mac_signing: the notary log did not come in time: xcrun notarytool log {sid}', flush=True)


def notarize(app, staple=True, best_effort_staple=False):
    """Sends `app` to Apple's notary service, waits for its verdict (its log printed when not Accepted) and staples the
    ticket to it, so Gatekeeper lets it open downloaded, offline too. In `run`'s keychain (STILLFAIL_NOTARY_PROFILE)."""
    profile = os.environ.get('STILLFAIL_NOTARY_PROFILE')
    if not profile:
        raise SystemExit('mac_signing: notarize runs under `mac_signing.py run` (no STILLFAIL_NOTARY_PROFILE)')
    auth = ['--keychain-profile', profile, '--keychain', os.environ['STILLFAIL_SIGNING_KEYCHAIN']]
    is_dmg = Path(app).suffix.lower() == '.dmg'
    until = os.environ.get('STILLFAIL_NOTARY_UNTIL')
    until = int(until) if until else None
    if is_dmg:
        verdict = verdict_of(app, auth, until)
    else:
        with tempfile.TemporaryDirectory(prefix='stillfail-notarize-', dir=os.environ.get('RUNNER_TEMP')) as directory:
            archive = str(Path(directory) / (Path(app).stem + '.zip'))
            run(['ditto', '-c', '-k', '--sequesterRsrc', '--keepParent', app, archive])
            verdict = verdict_of(archive, auth, until)
    if verdict.get('status') != 'Accepted':
        refusal_log(verdict.get('id', ''), auth, until)
        raise SystemExit(f'mac_signing: Apple said no to {app}: {verdict.get("status")} ({verdict.get("id")})')
    # (staple validates what it stapled: "The staple and validate action worked!". Validating again asked Apple's
    # CloudKit once more, and a connection it dropped failed main's beta with the app notarized and stapled, run
    # 39682975188)
    # (Gatekeeper's verdict only on what is stapled: unstapled, spctl asks Apple for a ticket it may not yet hand out
    # seconds after Accepted, "Unnotarized Developer ID", which failed main's mbui beta, run 40053983329)
    if staple:
        stapled = False
        attempts = 3 if best_effort_staple else 1
        for attempt in range(1, attempts + 1):
            r = subprocess.run(['xcrun', 'stapler', 'staple', app])
            if r.returncode == 0:
                stapled = True
                break
            if attempt < attempts:
                print(f'mac_signing: stapler attempt {attempt}/{attempts} failed (rc={r.returncode}); retrying in 5s', flush=True)
                time.sleep(5)
        if not stapled:
            if not best_effort_staple:
                raise SystemExit(f'mac_signing: xcrun stapler staple {app} failed')
            print(f'mac_signing: warning: stapler failed for {app} after {attempts} attempts; continuing with online notarization ticket', flush=True)
        else:
            if is_dmg:
                run(['spctl', '--assess', '--type', 'open', '--context', 'context:primary-signature', '-vv', app])
            else:
                run(['spctl', '--assess', '--type', 'execute', '-vv', app])


if __name__ == '__main__':
    if sys.argv[1:2] == ['notarize'] and len(sys.argv) == 3:
        notarize(sys.argv[2])
    elif sys.argv[1:2] == ['notarize'] and sys.argv[3:] == ['--no-staple']:
        notarize(sys.argv[2], staple=False)
    elif sys.argv[1:2] == ['notarize'] and sys.argv[3:] == ['--best-effort-staple']:
        notarize(sys.argv[2], staple=True, best_effort_staple=True)
    elif sys.argv[1:3] == ['run', '--'] and len(sys.argv) > 3:
        with keychain() as opened:
            code = subprocess.run(sys.argv[3:], env=signing_env(opened)).returncode
        sys.exit(code)
    else:
        raise SystemExit(__doc__)
