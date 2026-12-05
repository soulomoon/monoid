"""Release selection must stay pinned as beta advances, and fail before publishing unsafe candidates."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('stable_plan', Path(__file__).with_name('stable-plan.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class StablePlanTest(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(['git', *args], stderr=subprocess.DEVNULL, text=True).strip()

    def commit(self, name):
        self.git('add', '.')
        self.git('commit', '-qm', name, '--allow-empty')
        return self.git('rev-parse', 'HEAD')

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.before = os.getcwd()
        os.chdir(self.tmp.name)
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('config', 'user.name', 'Release test')
        self.commit('initial')
        Path('docs/releases').mkdir(parents=True)
        Path('docs/releases/0.1.2.md').write_text('---\nversion: 2\ndate: 2026-10-02\nparts: [web, station, android, desktop]\n---\n- Compatible clients\n')
        self.release = self.commit('reviewed notes')
        self.newer = self.commit('beta advances')
        self.git('update-ref', 'refs/remotes/origin/main', self.newer)
        self.conclusion = 'success'
        self.expired = False
        self.artifact = 'cloud-web'
        self.original_output = module.output
        self.mock = patch.object(module, 'output', self.output)
        self.mock.start()

    def tearDown(self):
        self.mock.stop()
        os.chdir(self.before)
        self.tmp.cleanup()

    def output(self, *args):
        if args[0] == 'node':
            return json.dumps([{'version': int(f.name.split('.')[2])} for f in Path('docs/releases').glob('0.1.*.md')])
        if args[:3] == ('gh', 'run', 'list'):
            self.asked = (args[args.index('--branch') + 1], args[args.index('--commit') + 1])
            return json.dumps([{'databaseId': 1, 'conclusion': self.conclusion}])
        if args[:2] == ('gh', 'api'):
            return json.dumps({'artifacts': [{'name': f'{self.artifact}-{self.release}', 'expired': self.expired}]})
        return self.original_output(*args)

    def test_default_remains_pinned_when_beta_advances(self):
        self.assertEqual(module.plan(), {'sha': self.release, 'version': '2', 'web': 'artifact', 'ui': 'mbui'})
        self.assertEqual(self.asked, ('main', self.release))
        self.assertEqual(module.plan(self.release)['sha'], self.release)

    def pion_release(self, *paths, gone=()):
        """A release (its notes on main) whose checkout adds `paths` and takes `gone` away."""
        self.git('checkout', '-q', self.release)
        for path in paths:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            Path(path).write_text('x\n')
        for path in gone:
            Path(path).unlink()
        self.git('add', '-A')
        self.git('commit', '-qm', 'the release')
        sha = self.git('rev-parse', 'HEAD')
        n = self.git('rev-list', '--count', sha)
        for notes in Path('docs/releases').glob('0.1.*.md'):
            notes.unlink()
        Path(f'docs/releases/0.1.{n}.md').write_text(f'---\nversion: {n}\ndate: 2026-12-04\nparts: [web]\n---\n- Pion\n')
        self.git('add', '-A')
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('notes for it'))
        self.git('checkout', '-q', 'main')
        self.git('reset', '-q', '--hard', 'origin/main')
        self.release = sha
        return sha

    def test_a_pure_pion_release_takes_its_beta_s_pure_pion_web(self):
        action, assets, nomoon = '.github/actions/pion-ui/action.yml', 'apps/mbui/scripts/assets', 'test/mbui-nomoon-fallbacks.test.ts'
        with patch.dict(os.environ, {'STILLFAIL_UI': 'pion'}):
            # (a checkout that cannot build it: mbui's apps, and the mbui web the beta of that base named cloud-web-<sha>)
            self.assertEqual(module.plan(), {'sha': self.release, 'version': '2', 'web': 'artifact', 'ui': 'mbui'})
            pion = self.pion_release(action, assets, nomoon)
            # (the beta's mbui web, were there one of this revision, is not its web: built here)
            self.assertEqual(module.plan(), {'sha': pion, 'version': '3', 'web': 'build', 'ui': 'pion'})
            self.artifact = 'cloud-web-pion'
            self.assertEqual(module.plan(), {'sha': pion, 'version': '3', 'web': 'artifact', 'ui': 'pion'})
        self.assertEqual(module.plan()['ui'], 'mbui')

    def test_a_pure_pion_release_needs_no_moonbit(self):
        action, assets, nomoon = '.github/actions/pion-ui/action.yml', 'apps/mbui/scripts/assets', 'test/mbui-nomoon-fallbacks.test.ts'
        with patch.dict(os.environ, {'STILLFAIL_UI': 'pion'}):
            # (#10057..#10130^: pion-ui there, but win.sh's variant and scripts/assets still build MoonBit's tools)
            self.pion_release(action, assets)
            self.assertEqual(module.plan()['ui'], 'mbui')

    def test_a_pure_pion_release_with_apps_mbui_gone(self):
        with patch.dict(os.environ, {'STILLFAIL_UI': 'pion'}):
            Path('apps/mbui/scripts').mkdir(parents=True)
            Path('apps/mbui/scripts/assets').write_text('x\n')
            self.release = self.commit('mbui\'s assets')
            self.pion_release('.github/actions/pion-ui/action.yml', gone=['apps/mbui/scripts/assets'])
            self.assertEqual(module.plan()['ui'], 'pion')

    def test_a_release_after_apps_mbui_went_builds_the_pure_pion_ui(self):
        # (apps/mbui, libs/ui and pion/tools/mbt2pion-monoid gone: the app's scripts and toolchain pin in pion/app, no
        # apps/mbui/scripts/assets and no test/mbui-nomoon-fallbacks.test.ts)
        Path('apps/mbui/scripts').mkdir(parents=True)
        Path('apps/mbui/scripts/assets').write_text('x\n')
        Path('pion/tools/mbt2pion-monoid').mkdir(parents=True)
        Path('pion/tools/mbt2pion-monoid/manifest.toml').write_text('x\n')
        self.release = self.commit('mbui and its transpiler')
        after = ('.github/actions/pion-ui/action.yml', 'pion/app/scripts/beta.sh', 'pion/app/scripts/ci_build_pion_toolchain.sh',
                 'pion/app/TOOLCHAIN', 'pion/app/TOOLCHAIN_SEED')
        gone = ['apps/mbui/scripts/assets', 'pion/tools/mbt2pion-monoid/manifest.toml']
        with patch.dict(os.environ, {'STILLFAIL_UI': 'pion'}):
            a3 = self.pion_release(*after, gone=gone)
            self.assertEqual(module.plan(), {'sha': a3, 'version': '5', 'web': 'build', 'ui': 'pion'})
            self.artifact = 'cloud-web-pion'
            self.assertEqual(module.plan(), {'sha': a3, 'version': '5', 'web': 'artifact', 'ui': 'pion'})
        # (nor mbui's where STILLFAIL_UI asks for it: the release has none to build)
        with patch.dict(os.environ, {'STILLFAIL_UI': 'mbui'}):
            self.assertEqual(module.plan()['ui'], 'pion')

    def test_a_release_before_apps_mbui_went_keeps_its_own_ui(self):
        # (apps/mbui still there with pion/app/scripts/beta.sh absent: the pre-A3 rules decide, mbui's where asked)
        with patch.dict(os.environ, {'STILLFAIL_UI': 'mbui'}):
            self.pion_release('.github/actions/pion-ui/action.yml', 'apps/mbui/scripts/win.sh', 'test/mbui-nomoon-fallbacks.test.ts')
            self.assertEqual(module.plan()['ui'], 'mbui')
        with patch.dict(os.environ, {'STILLFAIL_UI': 'pion'}):
            self.assertEqual(module.plan()['ui'], 'pion')

    def test_failed_pipeline_is_not_publishable(self):
        self.conclusion = 'failure'
        with self.assertRaisesRegex(SystemExit, 'No successful'):
            module.plan()

    def test_expired_artifact_is_built_again_from_the_release(self):
        self.expired = True
        self.assertEqual(module.plan(), {'sha': self.release, 'version': '2', 'web': 'build', 'ui': 'mbui'})

    def test_a_base_on_main_is_found_by_its_count_with_its_notes_merged_after_it(self):
        self.git('rm', '-q', 'docs/releases/0.1.2.md')
        self.commit('beta advances again')
        Path('docs/releases').mkdir(parents=True)
        Path('docs/releases/0.1.3.md').write_text('---\nversion: 3\ndate: 2026-11-10\nparts: [web]\n---\n- The day before\n')
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('notes for the day before'))
        self.release = self.newer
        self.assertEqual(module.plan(), {'sha': self.newer, 'version': '3', 'web': 'artifact', 'ui': 'mbui'})
        self.git('tag', 'deployed/stable', self.git('rev-list', '--max-parents=0', 'HEAD'))
        self.assertEqual(module.plan(self.newer)['sha'], self.newer)

    def release_branch(self, same_notes=True):
        self.git('checkout', '-q', '-b', 'release/2026-11-10', self.release)
        self.commit('a serious fix, cherry-picked')
        notes = '---\nversion: 4\ndate: 2026-11-10\nparts: [web]\nbase: 2\nbranch: release/2026-11-10\n---\n- A fix\n'
        Path('docs/releases/0.1.4.md').write_text(notes)
        tip = self.commit('notes on the branch')
        self.git('update-ref', 'refs/remotes/origin/release/2026-11-10', tip)
        self.git('checkout', '-q', 'main')
        Path('docs/releases/0.1.4.md').write_text(notes if same_notes else notes.replace('A fix', 'Another'))
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('the branch\'s notes on main'))
        return tip

    def test_a_release_branch_is_its_newest_commit_built_here_its_number_a_main_commit_s_too(self):
        tip = self.release_branch()
        self.assertEqual(module.plan(), {'sha': tip, 'version': '4', 'web': 'build', 'ui': 'mbui'})
        self.assertEqual(self.asked, ('release/2026-11-10', tip))
        self.assertEqual(module.plan(tip)['sha'], tip)
        self.git('tag', 'deployed/stable', tip)
        self.assertEqual(module.plan()['sha'], tip)

    def test_a_release_branch_carries_the_notes_main_has(self):
        self.release_branch(same_notes=False)
        with self.assertRaisesRegex(SystemExit, 'does not carry'):
            module.plan()

    def test_after_a_release_branch_the_next_base_on_main_is_not_backwards(self):
        tip = self.release_branch()
        self.git('tag', 'deployed/stable', tip)
        Path('docs/releases/0.1.5.md').write_text('---\nversion: 5\ndate: 2026-11-11\nparts: [web]\n---\n- Next day\n')
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('the next notes'))
        self.release = self.git('rev-parse', 'HEAD')
        self.assertEqual(module.plan(), {'sha': self.release, 'version': '5', 'web': 'artifact', 'ui': 'mbui'})

    def test_not_above_the_last_release_rejects(self):
        tip = self.release_branch()
        self.git('tag', 'deployed/stable', tip)
        Path('docs/releases/0.1.3.md').write_text('---\nversion: 3\ndate: 2026-11-11\nparts: [web]\n---\n- Older\n')
        self.git('update-ref', 'refs/remotes/origin/main', self.commit('notes naming an older commit'))
        with self.assertRaisesRegex(SystemExit, 'not above'):
            module.plan(self.newer)

    def test_missing_notes_for_revision_rejects(self):
        with self.assertRaises(subprocess.CalledProcessError):
            module.plan(self.newer)

    def test_branch_revision_cannot_access_production(self):
        branch = self.commit('not on main')
        with self.assertRaises(subprocess.CalledProcessError):
            module.plan(branch)

    def test_downgrade_rejects_but_retry_is_allowed(self):
        self.git('tag', 'deployed/stable', self.release)
        self.assertEqual(module.plan()['sha'], self.release)
        self.git('tag', '-f', 'deployed/stable', self.newer)
        with self.assertRaises(subprocess.CalledProcessError):
            module.plan()

    def test_untrusted_revision_is_not_a_git_option(self):
        with self.assertRaisesRegex(SystemExit, 'full commit SHA'):
            module.plan('--help')


class PromoteWebTest(unittest.TestCase):
    """scripts/promote-web.py as stable.yml runs it: main's copy, run from elsewhere over the release's checkout."""

    def run_promote(self, env):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            sha = 'a' * 40
            # (the release's checkout: its cloud/deploy.py notes what it was given)
            repo = tmp / 'checkout'
            (repo / 'cloud').mkdir(parents=True)
            (repo / 'cloud' / 'deploy.py').write_text(
                'import sys, pathlib\npathlib.Path(sys.argv[0]).with_name("deployed").write_text(" ".join(sys.argv[1:]))\n')
            # (gh: the run, its artifacts, and the download of the one asked for)
            bin_dir = tmp / 'bin'
            bin_dir.mkdir()
            (bin_dir / 'gh').write_text(f"""#!/usr/bin/env python3
import json, pathlib, sys
a = sys.argv[1:]
if a[:2] == ['run', 'list']:
    print(json.dumps([{{'databaseId': 7, 'conclusion': 'success'}}]))
elif a[:1] == ['api']:
    names = ['cloud-web-{sha}', 'cloud-web-pion-{sha}', 'monoid-cloud-web-{sha}', 'monoid-cloud-web-pion-{sha}']
    print(json.dumps({{'artifacts': [{{'name': n, 'expired': False}} for n in names]}}))
elif a[:2] == ['run', 'download']:
    out = pathlib.Path(a[a.index('-D') + 1])
    (out / 'build.json').write_text(json.dumps({{'revision': '{sha}'}}))
    pathlib.Path('{tmp}/asked').write_text(a[a.index('-n') + 1])
""")
            (bin_dir / 'gh').chmod(0o755)
            script = tmp / 'elsewhere' / 'promote-web.py'
            script.parent.mkdir()
            script.write_text((Path(__file__).resolve().parents[1] / 'scripts' / 'promote-web.py').read_text())
            run_env = {**os.environ, 'PATH': f'{bin_dir}{os.pathsep}{os.environ["PATH"]}', 'STILLFAIL_REPO_ROOT': str(repo), **env}
            subprocess.run([sys.executable, str(script), '--revision', sha], env=run_env, check=True, capture_output=True)
            return (tmp / 'asked').read_text(), (repo / 'cloud' / 'deployed').read_text().split()[0]

    def test_the_pure_pion_web_and_monoid_s(self):
        sha = 'a' * 40
        self.assertEqual(self.run_promote({'STILLFAIL_UI': 'pion', 'STILLFAIL_CLOUD': ''}), (f'cloud-web-pion-{sha}', 'promote-web'))
        self.assertEqual(self.run_promote({'STILLFAIL_UI': 'pion', 'STILLFAIL_CLOUD': 'monoid'}), (f'monoid-cloud-web-pion-{sha}', 'promote-web'))
        self.assertEqual(self.run_promote({'STILLFAIL_UI': '', 'STILLFAIL_CLOUD': ''}), (f'cloud-web-{sha}', 'promote-web'))


if __name__ == '__main__':
    unittest.main()


class StablePinTest(unittest.TestCase):
    """stable.yml's mbui-web pin step, run as it is over a release's files."""
    A = ('0123456789abcdef' * 3)[:40]
    B = ('fedcba9876543210' * 3)[:40]

    @classmethod
    def setUpClass(cls):
        text = Path(__file__).with_name('workflows').joinpath('stable.yml').read_text()
        job = text[text.index('\n  mbui-web:\n'):]
        at = job.index('      - id: pin\n')
        body = job[job.index('        run: |\n', at) + len('        run: |\n'):]
        lines = []
        for line in body.split('\n'):
            if line.strip() and not line.startswith('          '):
                break
            lines.append(line[10:])
        cls.script = '\n'.join(lines)

    def run_pin(self, files):
        with tempfile.TemporaryDirectory() as d:
            for name, content in files.items():
                Path(d, name).parent.mkdir(parents=True, exist_ok=True)
                Path(d, name).write_bytes(content.encode())
            out = Path(d, 'out')
            out.write_text('')
            r = subprocess.run(['bash', '-e', '-c', self.script], cwd=d, env={**os.environ, 'GITHUB_OUTPUT': str(out)}, capture_output=True, text=True)
            said = dict(l.split('=', 1) for l in out.read_text().split('\n') if '=' in l)
            return r.returncode, said

    def manifest(self, *lines):
        return {'pion/tools/mbt2pion-monoid/manifest.toml': ''.join(l + '\n' for l in lines)}

    def test_toolchain_and_its_seed(self):
        self.assertEqual(self.run_pin({'pion/app/TOOLCHAIN': self.A + '\n', 'pion/app/TOOLCHAIN_SEED': self.A + '\n'}), (0, {'pion_sha': self.A, 'use_seed': 'true'}))
        self.assertEqual(self.run_pin({'pion/app/TOOLCHAIN': self.A, 'pion/app/TOOLCHAIN_SEED': self.B}), (0, {'pion_sha': self.A, 'use_seed': 'false'}))

    def test_toolchain_without_a_good_seed_fails(self):
        for seed in (None, '', '\n', self.A + '\n\n', self.A.upper(), self.A + '\x00'):
            files = {'pion/app/TOOLCHAIN': self.A + '\n'}
            if seed is not None:
                files['pion/app/TOOLCHAIN_SEED'] = seed
            rc, said = self.run_pin(files)
            self.assertNotEqual(rc, 0, repr(seed))
            self.assertEqual(said, {}, repr(seed))

    def test_old_manifest_with_no_seed_builds_without_one(self):
        self.assertEqual(self.run_pin(self.manifest(f'mbt2pion_commit = "{self.A}"')), (0, {'pion_sha': self.A, 'use_seed': 'false'}))

    def test_old_manifest_with_a_bad_seed_fails(self):
        for bad in ('"xyz"', '""', f'"{self.A[:39]}"', f'"{self.A.upper()}"'):
            rc, said = self.run_pin(self.manifest(f'mbt2pion_commit = "{self.A}"', f'mbt2pion_seed_commit = {bad}'))
            self.assertNotEqual(rc, 0, bad)
            self.assertEqual(said, {}, bad)

    def test_old_manifest_with_a_seed(self):
        self.assertEqual(self.run_pin(self.manifest(f'mbt2pion_commit = "{self.A}"', f'mbt2pion_seed_commit = "{self.A}"')), (0, {'pion_sha': self.A, 'use_seed': 'true'}))
        self.assertEqual(self.run_pin(self.manifest(f'mbt2pion_commit = "{self.A}"', f'mbt2pion_seed_commit = "{self.B}"')), (0, {'pion_sha': self.A, 'use_seed': 'false'}))
