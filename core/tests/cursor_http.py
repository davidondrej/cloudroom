#!/usr/bin/env python3
"""Disposable Cursor account HTTP checks with a deterministic CLI; no real credentials."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

from core_e2e import BINARY, Service, run, until

KEY = 'cursor-test-key-PRIVATE-CANARY'


def cursor():
    home = Path(os.environ['HOME'])
    if '-p' in sys.argv:
        pid = int(run('sh', '-c', 'sleep 30 >/dev/null 2>&1 & echo $!', start_new_session=True))
        os.kill(pid, signal.SIGTERM)
        until(lambda: not Path(f'/proc/{pid}').exists(), 'orphan still visible during turn', 2)
        return 42
    if '--list-models' in sys.argv:
        if 'CURSOR_API_KEY' in os.environ:
            good = os.environ['CURSOR_API_KEY'] == KEY
            print('default' if good else 'invalid key')
            return 0 if good else 1
        # A sign-in: Cursor refuses a token it no longer accepts (`stale`), while `status` still says yes.
        if (home / 'connected').exists() and not (home / 'stale').exists():
            print('default')
            return 0
        print('Authentication required', file=sys.stderr)
        return 1
    if 'status' in sys.argv:
        print(json.dumps({'isAuthenticated': (home / 'connected').exists(), 'userInfo': {'email': 'fixture@example.invalid'}}))
        return 0
    if 'login' in sys.argv:
        assert os.environ.get('NO_OPEN_BROWSER') == '1'
        with (home / 'attempts').open('a') as log: log.write('login\n')
        (home / 'login-pid').write_text(str(os.getpid()))
        print('Open https://cursor.com/loginDeepControl?challenge=fixture&uuid=fixture&mode=login&redirectTarget=cli', flush=True)
        while not (home / 'finish').exists(): time.sleep(.03)
        (home / 'connected').touch()
        return 0
    raise AssertionError('Unexpected Cursor invocation')


@unittest.skipUnless(sys.platform == 'linux', 'Linux subreaper')
class CursorDriver(unittest.TestCase):
    def test_reaps_orphan_during_turn_and_keeps_cursor_exit_status(self):
        session = '00000000-0000-0000-0000-000000000001'
        with tempfile.TemporaryDirectory() as home, subprocess.Popen(
            [BINARY, '--cursor-driver', Path(__file__).resolve()], env={'HOME': home, 'TMPDIR': home},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        ) as driver:
            def request(method, **params):
                print(json.dumps({'id': 1, 'method': method, 'params': {'sessionId': session, **params}}),
                      file=driver.stdin, flush=True)
                return json.loads(driver.stdout.readline())

            Path(home, 'connected').touch()
            self.assertIn('result', request('session/load', cwd=home))
            error = request('session/prompt', prompt=[{'type': 'text', 'text': 'stop tool'}])['error']
            self.assertEqual(error['message'], 'exit code 42')


class CursorAccounts(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='cloudroom-cursor-auth-')
        self.root = Path(self.directory.name)
        self.home = self.root / 'home'
        self.cursor_home = self.home / '.cursor'
        self.cursor_home.mkdir(parents=True)
        (self.home / '.codex').mkdir()
        (self.home / '.local/bin').mkdir(parents=True)
        (self.home / '.local/bin/cursor-agent').symlink_to(Path(__file__).resolve())
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        run('git', 'init', '--quiet', str(self.repo))
        self.state = self.root / 'state'
        self.state.mkdir()
        env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'CLOUDROOM_UNPROTECTED_TEST_MODE': '1',
               'CLOUDROOM_LISTEN': '127.0.0.1:0', 'CLOUDROOM_TOKEN': 'fixture-' + 'x' * 40,
               'CLOUDROOM_STATE_DIR': str(self.state), 'CLOUDROOM_REPOSITORY': str(self.repo),
               'CLOUDROOM_LOCAL_HISTORY': '1', 'CLOUDROOM_STORE': 'fixture',
               'CLOUDROOM_ACCOUNT_HOME': str(self.home),
               'CLOUDROOM_CODEX_BINARY': str(Path(__file__).resolve()),
               'CLOUDROOM_CODEX_HOME': str(self.home / '.codex'), 'CLOUDROOM_MODEL': 'fixture'}
        self.env = env
        self.service = Service(env, self.root / 'core.log')
        self.addCleanup(self.directory.cleanup)
        self.addCleanup(self.service.stop)
        self.service.start()

    def tearDown(self):
        self.service.stop()
        self.directory.cleanup()

    def account(self, action=None, request='attempt', key=None):
        body = {'request_id': request, **({'api_key': key} if key is not None else {})}
        return self.service.request('POST' if action else 'GET', '/v1/accounts/cursor' + ('/' + action if action else ''), body if action else None, expected=202 if action else 200)

    def test_login_retry_cancel_and_restart(self):
        from workspaces import WorkspaceTests
        self.service.stop()
        WorkspaceTests.api(self)
        self.service.start()
        self.service.request('GET', '/v1/accounts/cursor', expected=401, token=None)
        self.assertEqual(self.account()['state'], 'missing')
        error = self.service.request('POST', '/v1/sessions', {'request_id': 'start', 'harness': 'cursor'}, expected=409)
        self.assertEqual(error['code'], 'cursor_auth_required')
        self.assertEqual(self.account('login')['state'], 'waiting')
        status = until(lambda: (v if (v := self.account()).get('verification_url') else None), 'Cursor login link', 10)
        self.assertTrue(status['verification_url'].startswith('https://cursor.com/loginDeepControl?'))
        self.assertEqual(self.account('login')['login_id'], 'attempt')
        self.assertEqual((self.home / 'attempts').read_text().splitlines(), ['login'])
        self.assertEqual(self.account('cancel', 'wrong-id')['state'], 'waiting')
        self.assertEqual(self.account('cancel')['state'], 'missing')
        self.account('login', 'success')
        (self.home / 'finish').touch()
        until(lambda: self.account()['state'] == 'connected', 'native browser login', 10)
        self.service.stop()
        self.service.start()
        self.assertEqual(self.account()['state'], 'connected')

    def test_stale_sign_in_asks_to_connect_again(self):
        (self.home / 'connected').touch()
        self.assertEqual(self.account()['state'], 'connected')
        # `status` still says yes; only listing models shows Cursor no longer accepts the saved token.
        (self.home / 'stale').touch()
        self.service.stop()
        self.service.start()
        self.assertEqual(self.account()['state'], 'missing')

    def test_key_is_private_verified_and_never_recorded(self):
        self.assertEqual(self.account('key', key='invalid')['state'], 'error')
        destination = self.cursor_home / 'cloudroom-api-key'
        self.assertFalse(destination.exists())
        self.assertEqual(self.account('key', key=KEY)['state'], 'connected')
        self.assertEqual(destination.read_text(), KEY)
        self.assertEqual(destination.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.account('key', key='invalid')['state'], 'error')
        self.assertEqual(destination.read_text(), KEY)
        self.service.stop()
        self.service.start()
        self.assertEqual(self.account()['state'], 'connected')
        self.service.stop()
        for path in self.state.rglob('*'):
            if path.is_file(): self.assertNotIn(KEY.encode(), path.read_bytes(), str(path))
        self.assertNotIn(KEY, (self.root / 'core.log').read_text())

    def test_key_symlink_is_not_followed(self):
        outside = self.root / 'unrelated'
        outside.write_text('preserve')
        (self.cursor_home / 'cloudroom-api-key').symlink_to(outside)
        self.assertEqual(self.account('key', key=KEY)['state'], 'error')
        self.assertEqual(outside.read_text(), 'preserve')

    def test_shutdown_cancels_owned_login(self):
        self.account('login')
        until(lambda: (self.home / 'login-pid').exists(), 'owned login process', 10)
        self.service.stop()
        self.service.start()
        self.assertEqual(self.account()['state'], 'missing')


if __name__ == '__main__':
    if any(arg in sys.argv for arg in ('status', 'login', '--list-models', '-p')):
        sys.exit(cursor())
    unittest.main()
