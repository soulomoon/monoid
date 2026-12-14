"""mac_signing.py's notary wait (python3 -m unittest discover -s .github -p 'test_mac_signing.py'): one submission,
its id said at once, the verdict waited for until a bound at most (asked again for the same id when the asking failed),
never submitted again; every notary command under the one deadline."""
import contextlib
import importlib.util
import io
import json
import subprocess
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('mac_signing', Path(__file__).with_name('mac_signing.py'))
mac_signing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mac_signing)


class Clock:
    """A test clock: what time it is, moved on by the waits between tries (never by the commands themselves, unless
    a command's answer says how long it took)."""

    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class Notary:
    """A stand-in for `xcrun notarytool`: what each submit, wait and log answers, every call kept. An answer is
    (exit code, stdout as dict or text[, stderr[, seconds it took]]) or an exception to raise."""

    def __init__(self, submit, wait, log=(), clock=None):
        self.answers = {'submit': list(submit), 'wait': list(wait), 'log': list(log)}
        self.calls, self.clock = [], clock

    def __call__(self, args, **kwargs):
        self.calls.append((args, kwargs))
        answer = self.answers[args[2]].pop(0)
        if isinstance(answer, BaseException):
            raise answer
        code, out, err, took = (*answer, '', 0)[:4]
        if self.clock and took:
            self.clock.now += took
        return subprocess.CompletedProcess(args, code, stdout=json.dumps(out) if isinstance(out, dict) else out, stderr=err)

    def verbs(self):
        return [a[2] for a, _ in self.calls]


def run(notary, until=None, clock=None):
    clock = clock or Clock()
    said = io.StringIO()
    with contextlib.redirect_stdout(said), contextlib.redirect_stderr(io.StringIO()):
        try:
            verdict = mac_signing.verdict_of('/tmp/app.dmg', ['--keychain-profile', 'p'], until, run_cmd=notary, clock=clock, wait=clock.sleep)
            return verdict, None, said.getvalue()
        except SystemExit as e:
            return None, str(e), said.getvalue()


class VerdictOf(unittest.TestCase):
    def setUp(self):
        self.again = mac_signing.SUBMIT_AGAIN_AFTER

    def tearDown(self):
        mac_signing.SUBMIT_AGAIN_AFTER = self.again

    def test_accepted_within_the_bound(self):
        notary = Notary([(0, {'id': 'abc-1', 'message': 'Successfully uploaded file'})], [(0, {'id': 'abc-1', 'status': 'Accepted'})])
        verdict, ended, said = run(notary, until=1120)
        self.assertIsNone(ended)
        self.assertEqual(verdict['status'], 'Accepted')
        self.assertEqual(notary.verbs(), ['submit', 'wait'])
        self.assertNotIn('--wait', notary.calls[0][0], 'the submit returns with its id, not the verdict')
        self.assertEqual(notary.calls[0][1]['timeout'], 120, 'the upload under the same deadline')
        wait_args, wait_kwargs = notary.calls[1]
        self.assertEqual(wait_args[3], 'abc-1')
        self.assertEqual(wait_args[-2:], ['--timeout', '120s'])
        self.assertEqual(wait_kwargs['timeout'], 120, 'the process given no more than what is left')
        self.assertEqual(said.splitlines(), ['notarytool: submitted abc-1 for app.dmg', 'notarytool: abc-1 Accepted after 0 s'])

    def test_the_bound_reached_ends_this_with_the_id_and_no_second_submit(self):
        # notarytool wait's own timeout: no verdict in its answer, and the time used up
        clock = Clock()
        notary = Notary([(0, {'id': 'abc-2'})], [(1, {'id': 'abc-2', 'status': 'In Progress'}, '', 100)], clock=clock)
        verdict, ended, said = run(notary, until=1100, clock=clock)
        self.assertIsNone(verdict)
        self.assertIn("Apple's notary has not answered for abc-2", ended)
        self.assertIn('the Mac beta is left for the next round', ended)
        self.assertEqual(notary.verbs(), ['submit', 'wait'], 'submitted once, never again')
        self.assertIn('notarytool: submitted abc-2 for app.dmg', said)
        self.assertIn('notarytool: abc-2 In Progress after 100 s', said)
        # the process given up on past its own bound (notarytool not ending): the same
        clock = Clock()
        notary = Notary([(0, {'id': 'abc-3'})], [subprocess.TimeoutExpired(['xcrun'], 115)], clock=clock)
        clock_moves = notary.__call__

        def late(args, **kwargs):
            if args[2] == 'wait':
                clock.now = 1115
            return clock_moves(args, **kwargs)
        verdict, ended, said = run(late, until=1100, clock=clock)
        self.assertIn("Apple's notary has not answered for abc-3", ended)
        self.assertEqual(notary.verbs(), ['submit', 'wait'])

    def test_a_failed_ask_is_asked_again_for_the_same_id_while_time_is_left(self):
        # one HTTP 503 on the status query with 120 s left: asked again, Accepted, nothing submitted again
        clock = Clock()
        notary = Notary([(0, {'id': 'abc-8'})],
                        [(1, '', 'Error: HTTP status code: 503. Service Unavailable', 3), (0, {'id': 'abc-8', 'status': 'Accepted'})], clock=clock)
        verdict, ended, said = run(notary, until=1120, clock=clock)
        self.assertIsNone(ended)
        self.assertEqual(verdict['status'], 'Accepted')
        self.assertEqual(notary.verbs(), ['submit', 'wait', 'wait'])
        self.assertEqual(notary.calls[2][0][3], 'abc-8', 'the same submission asked again')
        self.assertEqual(notary.calls[2][0][-1], f'{1120 - 1000 - 3 - mac_signing.WAIT_AGAIN_AFTER}s', 'the second ask within what is left')
        # a failed ask with no more than the pause left: not asked again, said as not answered
        clock = Clock()
        notary = Notary([(0, {'id': 'abc-9'})], [(1, '', 'Error: HTTP status code: 503.', 112)], clock=clock)
        verdict, ended, said = run(notary, until=1120, clock=clock)
        self.assertIn("has not answered for abc-9 after 112 s", ended)
        self.assertEqual(notary.verbs(), ['submit', 'wait'])

    def test_an_answer_past_the_deadline_is_no_answer_in_time(self):
        # a notarytool wait ignoring its own --timeout, Accepted 4 s after a deadline 3 s out: not a success
        clock = Clock()
        notary = Notary([(0, {'id': 'abc-13'})], [(0, {'id': 'abc-13', 'status': 'Accepted'}, '', 4)], clock=clock)
        verdict, ended, said = run(notary, until=1003, clock=clock)
        self.assertIsNone(verdict)
        self.assertIn("has not answered for abc-13 in time (4 s)", ended)
        self.assertEqual(notary.calls[1][1]['timeout'], 3)

    def test_a_5xx_is_asked_again_whatever_its_words(self):
        clock = Clock()
        notary = Notary([(0, {'id': 'abc-14'})],
                        [(1, '', 'Error: HTTP status code: 503. authentication service temporarily unavailable', 1),
                         (0, {'id': 'abc-14', 'status': 'Accepted'})], clock=clock)
        verdict, ended, said = run(notary, until=1120, clock=clock)
        self.assertIsNone(ended)
        self.assertEqual(verdict['status'], 'Accepted')
        self.assertEqual(notary.verbs(), ['submit', 'wait', 'wait'])
        # no status said: the specific words for a refusal decide
        notary = Notary([(0, {'id': 'abc-15'})], [(1, '', 'Error: Unable to authenticate. Invalid credentials.')])
        verdict, ended, said = run(notary, until=1120)
        self.assertIn("refused to say how abc-15 went", ended)
        self.assertEqual(notary.verbs(), ['submit', 'wait'])

    def test_a_refusal_of_our_credentials_is_said_as_that(self):
        notary = Notary([(0, {'id': 'abc-10'})], [(1, '', 'Error: HTTP status code: 401. Unable to authenticate.')])
        verdict, ended, said = run(notary, until=1120)
        self.assertIn("refused to say how abc-10 went", ended)
        self.assertIn('401', ended)
        self.assertNotIn('has not answered', ended)
        self.assertEqual(notary.verbs(), ['submit', 'wait'], 'never asked again')

    def test_no_time_left_sends_nothing(self):
        notary = Notary([], [])
        verdict, ended, said = run(notary, until=1000)
        self.assertIn("the upload to Apple's notary did not finish in time", ended)
        self.assertEqual(notary.verbs(), [])

    def test_an_upload_past_the_deadline_is_not_sent_again(self):
        mac_signing.SUBMIT_AGAIN_AFTER = (0, 0)
        notary = Notary([subprocess.TimeoutExpired(['xcrun'], 100)], [])
        verdict, ended, said = run(notary, until=1100)
        self.assertIn("did not finish in time (no submission id after 100 s)", ended)
        self.assertEqual(notary.verbs(), ['submit'], 'no second upload')
        # a failed upload with no time for the pause before trying again: not tried again
        mac_signing.SUBMIT_AGAIN_AFTER = (30, 30)
        clock = Clock()
        notary = Notary([(1, 'HTTP status code: 500', '', 80)], [], clock=clock)
        verdict, ended, said = run(notary, until=1100, clock=clock)
        self.assertIn('no time left to try again', ended)
        self.assertEqual(notary.verbs(), ['submit'])

    def test_apple_saying_no_is_a_verdict_told_apart_from_no_answer(self):
        notary = Notary([(0, {'id': 'abc-5'})], [(1, {'id': 'abc-5', 'status': 'Invalid'})])
        verdict, ended, said = run(notary, until=1100)
        self.assertIsNone(ended)
        self.assertEqual(verdict['status'], 'Invalid')
        self.assertIn('notarytool: abc-5 Invalid after 0 s', said)

    def test_unbounded_without_until_and_said_without_the_beta(self):
        notary = Notary([(0, {'id': 'abc-6'})], [(0, {'id': 'abc-6', 'status': 'Accepted'})])
        verdict, ended, said = run(notary, until=None)
        self.assertIsNone(notary.calls[0][1]['timeout'])
        self.assertNotIn('--timeout', notary.calls[1][0])
        self.assertIsNone(notary.calls[1][1]['timeout'])
        # stable.yml's: asks that keep failing end after WAIT_TRIES_UNBOUNDED, never naming the Mac beta
        fails = [(1, '', 'Error: HTTP status code: 503.')] * mac_signing.WAIT_TRIES_UNBOUNDED
        notary = Notary([(0, {'id': 'abc-11'})], fails)
        verdict, ended, said = run(notary, until=None)
        self.assertIn("has not answered for abc-11", ended)
        self.assertNotIn('beta', ended)
        self.assertEqual(notary.verbs().count('wait'), mac_signing.WAIT_TRIES_UNBOUNDED)

    def test_a_submit_with_no_answer_is_tried_again_and_waited_on_once(self):
        mac_signing.SUBMIT_AGAIN_AFTER = (0, 0)
        notary = Notary([(1, 'HTTP status code: 500'), (0, {'id': 'abc-7'})], [(0, {'id': 'abc-7', 'status': 'Accepted'})])
        verdict, ended, said = run(notary, until=1100)
        self.assertEqual(verdict['status'], 'Accepted')
        self.assertEqual(notary.verbs(), ['submit', 'submit', 'wait'])


class RefusalLog(unittest.TestCase):
    def test_the_log_under_the_same_deadline(self):
        notary = Notary([], [], log=[(0, 'log')])
        with contextlib.redirect_stdout(io.StringIO()):
            mac_signing.refusal_log('abc-12', ['--keychain-profile', 'p'], until=1060, run_cmd=notary, clock=Clock())
        self.assertEqual(notary.calls[0][1]['timeout'], 60)
        notary = Notary([], [], log=[subprocess.TimeoutExpired(['xcrun'], 60)])
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            mac_signing.refusal_log('abc-12', ['--keychain-profile', 'p'], until=1060, run_cmd=notary, clock=Clock())
        self.assertIn('xcrun notarytool log abc-12', said.getvalue())
        notary = Notary([], [])
        with contextlib.redirect_stdout(io.StringIO()):
            mac_signing.refusal_log('abc-12', ['--keychain-profile', 'p'], until=1000, run_cmd=notary, clock=Clock())
        self.assertEqual(notary.calls, [], 'no time left: not asked')


if __name__ == '__main__':
    unittest.main()
