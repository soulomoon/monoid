import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

spec = importlib.util.spec_from_file_location('deploy', Path(__file__).with_name('deploy.py'))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class RelayContainer(unittest.TestCase):
    def test_monoid_keeps_the_container_bound_to_its_relay_namespace(self):
        template = deploy.read_template(deploy.PARTS['relay'])
        stillfail = deploy.for_cloud(template, '')
        monoid = deploy.for_cloud(template, 'monoid')
        self.assertEqual(stillfail['containers'][0]['name'], 'stillfail-relay-relay')
        self.assertEqual(monoid['containers'], [{**stillfail['containers'][0], 'name': 'ember-relay-relay'}])
        self.assertEqual(monoid['name'], stillfail['name'])
        self.assertEqual(monoid['durable_objects'], stillfail['durable_objects'])


def build_dir(root: Path) -> Path:
    build = root / 'cloud-web'
    build.mkdir()
    (build / 'index.html').write_text('<!doctype html>\n')
    (build / 'build.json').write_text(json.dumps({'version': '0.1.9999', 'revision': 'abc'}) + '\n')
    return build


class WebJsonAccount(unittest.TestCase):
    # `r2 object put` takes no --config: the account must be given by CLOUDFLARE_ACCOUNT_ID, or wrangler takes the
    # one the deploy before cached (still.fail's, when stable deploys monoid's next).
    def test_put_names_the_account_over_the_environment(self):
        with tempfile.TemporaryDirectory() as root, \
                mock.patch.dict(os.environ, {'CLOUDFLARE_ACCOUNT_ID': 'cached-other', 'KEPT': 'yes'}), \
                mock.patch.object(deploy, 'wrangler') as wrangler:
            build = build_dir(Path(root))
            deploy.say_web_build(build, beta=False, account='monoid-account')
            deploy.say_web_build(build, beta=True, account='monoid-account', env={'GIVEN': '1', 'CLOUDFLARE_ACCOUNT_ID': 'x'})
        first, second = wrangler.call_args_list
        self.assertEqual(first.args[:4], ('r2', 'object', 'put', 'stillfail-releases/web.json'))
        self.assertEqual(first.kwargs['env']['CLOUDFLARE_ACCOUNT_ID'], 'monoid-account')
        self.assertEqual(first.kwargs['env']['KEPT'], 'yes')
        self.assertEqual(second.args[3], 'stillfail-releases/web-beta.json')
        self.assertEqual(second.kwargs['env'], {'GIVEN': '1', 'CLOUDFLARE_ACCOUNT_ID': 'monoid-account'})

    def test_promote_web_uses_one_account_for_deploy_and_put(self):
        response = mock.MagicMock()
        response.__enter__.return_value.status = 200
        templates = {name: deploy.read_template(name) for name in ('wrangler.jsonc', deploy.PARTS['web'])}
        with tempfile.TemporaryDirectory() as root, \
                mock.patch.object(deploy, 'ROOT', Path(root)), \
                mock.patch.object(deploy, 'read_template', lambda name='wrangler.jsonc': json.loads(json.dumps(templates[name]))), \
                mock.patch.object(deploy, 'account_id', return_value='monoid-account') as account_id, \
                mock.patch.object(deploy, 'wrangler') as wrangler, \
                mock.patch.object(deploy.urllib.request, 'urlopen', return_value=response):
            build = build_dir(Path(root))
            deploy.promote_web(str(build))
            local = json.loads((Path(root) / 'wrangler.web.local.json').read_text())
        account_id.assert_called_once_with()
        self.assertEqual(local['account_id'], 'monoid-account')
        self.assertEqual(local['assets']['directory'], str(build.resolve()))
        deployed, put = wrangler.call_args_list
        self.assertEqual(deployed.args[0], 'deploy')
        self.assertEqual(put.args[:3], ('r2', 'object', 'put'))
        self.assertEqual(put.kwargs['env']['CLOUDFLARE_ACCOUNT_ID'], 'monoid-account')

    def test_wrangler_retries_cloudflare_auth_500_not_4xx(self):
        err500 = mock.Mock(returncode=1, stdout='', stderr='A request to the Cloudflare API (/accounts) failed.\n  Authorization server error [code: 500]\n')
        ok = mock.Mock(returncode=0, stdout='{"accounts":[{"id":"acct-1"}]}', stderr='')
        with mock.patch.object(deploy.subprocess, 'run', side_effect=[err500, ok]) as run, \
                mock.patch.object(deploy.time, 'sleep') as sleep:
            out = deploy.wrangler('whoami', '--json', capture=True)
        self.assertEqual(out, ok.stdout)
        self.assertEqual(run.call_count, 2)
        sleep.assert_called_once_with(5)

        err403 = mock.Mock(returncode=1, stdout='', stderr='Authentication error [code: 10000]\n')
        with mock.patch.object(deploy.subprocess, 'run', side_effect=[err403]) as run, \
                mock.patch.object(deploy.time, 'sleep') as sleep:
            with self.assertRaises(deploy.subprocess.CalledProcessError):
                deploy.wrangler('whoami', '--json', capture=True)
        self.assertEqual(run.call_count, 1)
        sleep.assert_not_called()



class StatusPage(unittest.TestCase):
    # monoid.build/status is still.fail's page made monoid's: its mark, its name in its words, the API it asks.
    def test_another_cloud_has_its_own_status_page(self):
        with tempfile.TemporaryDirectory() as root, mock.patch.object(deploy, 'REPO', Path(root)):
            out = deploy.status_site('monoid')
            page = (out / 'status.html').read_text()
        self.assertEqual(out, Path(root) / 'dist' / 'cloud-status')
        self.assertIn('<a class="brand" href="/">monoid</a>', page)
        self.assertIn('https://app.monoid.build/v1/status', page)
        self.assertIn('<title>状态 · monoid</title>', page)
        self.assertIn('"Status · monoid"', page)
        self.assertIn('连不上 monoid cloud', page)
        self.assertNotIn('app.still.fail', page)
        self.assertNotRegex(page, r'(?<![\w.-])still\.fail(?![\w-])|still<i>')

    def test_still_fail_deploys_its_page_as_it_is(self):
        self.assertEqual(deploy.status_site(''), Path(deploy.__file__).resolve().parent / 'status')

    def test_monoid_cloud_allows_pool_oauth_callback_origin(self):
        template = deploy.read_template('wrangler.jsonc')
        self.assertNotIn('OAUTH_EXTRA_ORIGINS', template.get('vars', {}))
        monoid_cfg = deploy.for_cloud(json.loads(json.dumps(template)), 'monoid')
        self.assertEqual(monoid_cfg['vars'].get('OAUTH_EXTRA_ORIGINS'), 'https://pool.monoid.build')

if __name__ == '__main__': unittest.main()
