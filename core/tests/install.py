#!/usr/bin/env python3
"""Installer contract checks using a temporary directory, never host configuration."""
import importlib.util
import errno
import json
import os
from pathlib import Path
import tempfile
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('installer', Path(__file__).resolve().parents[1] / 'install/configure.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class InstallerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='cloudroom-installer-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.directory = self.root / 'config'
        self.data = dict(userId='self-hosted-é', coreToken='safe-token-' * 4,
                         databaseUrl='postgresql://ordinary_user:ordinary%40password@localhost/history', release='test')
        self.calls = []
        environment = patch.dict(os.environ)
        environment.start(); self.addCleanup(environment.stop)
        os.environ.pop('CLOUDROOM_LISTEN', None)
        os.environ.pop('CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP', None)
        for name, path in [('CODE_ROOT', self.root / 'code'), ('CACHE_ROOT', self.root / 'cache'),
                           ('installed_version', lambda: 'test')]:
            setting = patch.object(installer, name, path)
            setting.start(); self.addCleanup(setting.stop)
        for target, value in [
            ('os.geteuid', lambda: 0), ('os.chown', lambda *args: None), ('os.fchown', lambda *args: None),
            ('os.getgrouplist', lambda name, gid: [gid]),
            ('pwd.getpwnam', lambda name: SimpleNamespace(pw_name=name, pw_uid=1001 if name == 'cloudroom-agent' else 1000,
                                                        pw_gid=1001 if name == 'cloudroom-agent' else 1000,
                                                        pw_dir=str(self.root / name))),
            ('subprocess.run', lambda args, **kwargs: self.calls.append(args)),
        ]:
            p = patch(target, value); p.start(); self.addCleanup(p.stop)

    def test_self_hosted_credentials_and_stable_retries(self):
        installer.configure(self.data, self.directory)
        path = self.directory / 'core.env'
        original = path.read_bytes()
        values = dict(line.split('=', 1) for line in path.read_text().splitlines())
        self.assertEqual(json.loads(values['CLOUDROOM_STORE']), self.data['userId'])
        self.assertEqual(json.loads(values['CLOUDROOM_DATABASE_URL']), self.data['databaseUrl'])
        self.assertEqual(json.loads(values['CLOUDROOM_LISTEN']), '127.0.0.1:9840')
        self.assertNotIn('CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP', values)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.directory.stat().st_mode & 0o777, 0o750)
        self.assertEqual((self.root / 'code').stat().st_mode & 0o777, 0o700)
        policy = self.directory / 'storage.json'
        saved = policy.read_bytes()
        installer.configure(self.data, self.directory)
        self.assertEqual(path.read_bytes(), original)
        self.assertEqual(policy.read_bytes(), saved)
        self.assertEqual(self.calls, [['systemctl', 'enable', '--now', 'cloudroom.service']] * 2)
        with self.assertRaisesRegex(ValueError, 'differs'):
            installer.configure({**self.data, 'databaseUrl': self.data['databaseUrl'] + '2'}, self.directory)
        self.assertEqual(path.read_bytes(), original)

    def test_explicit_listener_and_existing_bindings_survive_retries(self):
        with patch.dict(os.environ, CLOUDROOM_LISTEN='0.0.0.0:9840'):
            installer.configure(self.data, self.directory)
        path = self.directory / 'core.env'
        original = path.read_bytes()
        values = dict(line.split('=', 1) for line in path.read_text().splitlines())
        self.assertEqual(json.loads(values['CLOUDROOM_LISTEN']), '0.0.0.0:9840')
        self.assertNotIn('CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP', values)
        for listen in [None, '127.0.0.1:9840']:
            with patch.dict(os.environ, CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP='1'):
                if listen is not None:
                    os.environ['CLOUDROOM_LISTEN'] = listen
                installer.configure(self.data, self.directory)
            self.assertEqual(path.read_bytes(), original)
        self.assertEqual(self.calls, [['systemctl', 'enable', '--now', 'cloudroom.service']] * 3)

    def test_http_permission_is_saved_only_when_explicit_and_survives_retries(self):
        for index, permission in enumerate(['', '0', 'true', '01', ' 1 ', '1']):
            directory = self.root / f'permission-{index}'
            with self.subTest(permission=permission):
                with patch.dict(os.environ, CLOUDROOM_LISTEN='0.0.0.0:9840',
                                CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP=permission):
                    installer.configure(self.data, directory)
                path = directory / 'core.env'
                original = path.read_bytes()
                values = dict(line.split('=', 1) for line in path.read_text().splitlines())
                self.assertEqual(values.get('CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP'),
                                 json.dumps('1') if permission == '1' else None)
                installer.configure(self.data, directory)
                self.assertEqual(path.read_bytes(), original)

    def test_invalid_input_never_writes_configuration(self):
        for field, value in [('userId', ''), ('coreToken', 'weak'), ('coreToken', 'x' * 32 + ' '),
                             ('databaseUrl', 'https://localhost/history'), ('databaseUrl', 'postgres://localhost:bad/db'),
                             ('databaseUrl', 'postgres://localhost/db#fragment'), ('release', 'other'),
                             ('userId', 'bad\nCLOUDROOM_TOKEN=bad')]:
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                installer.configure({**self.data, field: value}, self.directory)
            self.assertFalse(self.directory.exists())
        self.assertEqual(self.calls, [])

    def test_configuration_symlink_is_rejected(self):
        target = self.root / 'target'; target.mkdir()
        self.directory.symlink_to(target)
        with self.assertRaisesRegex(ValueError, 'symlinks'):
            installer.configure(self.data, self.directory)
        self.assertEqual(list(target.iterdir()), [])

    def test_unsafe_accounts_are_rejected_before_writing(self):
        lookup = installer.pwd.getpwnam
        for name, field, value in [('cloudroom-agent', 'pw_uid', 0), ('cloudroom', 'pw_uid', 0),
                                   ('cloudroom-agent', 'pw_uid', 1000), ('cloudroom-agent', 'pw_gid', 0),
                                   ('cloudroom-agent', 'pw_gid', 1000)]:
            def account(requested):
                result = lookup(requested)
                if requested == name:
                    setattr(result, field, value)
                return result
            with self.subTest(name=name, field=field, value=value), patch('pwd.getpwnam', account):
                with self.assertRaisesRegex(ValueError, 'Separate unprivileged'):
                    installer.configure(self.data, self.directory)
            self.assertFalse(self.directory.exists())
        with patch('os.geteuid', return_value=1001), self.assertRaisesRegex(ValueError, 'administrator'):
            installer.configure(self.data, self.directory)
        with patch('os.getgrouplist', return_value=[1001, 0]), self.assertRaisesRegex(ValueError, 'primary group'):
            installer.configure(self.data, self.directory)
        self.assertFalse(self.directory.exists())
        self.assertEqual(self.calls, [])

    def test_disk_policy_without_quotas_and_retries_preserve_settings(self):
        service, agent = installer.accounts()
        installer.setup_storage(self.directory, service, agent)
        policy = self.directory / 'storage.json'
        self.assertEqual(json.loads(policy.read_text()), {
            'agent_uid': 1001, 'agent_gid': 1001, 'cache_dir': str(self.root / 'cache'),
            'cgroup_root': '/sys/fs/cgroup/system.slice/cloudroom.service/agents',
        })
        self.assertEqual(policy.stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.root / 'cache').stat().st_mode & 0o777, 0o700)
        saved = {**json.loads(policy.read_text()), 'warning_bytes': 6_000_000_000}
        policy.write_text(json.dumps(saved))
        before = policy.read_bytes()
        installer.setup_storage(self.directory, service, agent)
        self.assertEqual(policy.read_bytes(), before)
        self.assertEqual(self.calls, [])
        outside = self.root / 'outside'; outside.write_text('keep')
        policy.unlink(); policy.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, 'symlinks'):
            installer.setup_storage(self.directory, service, agent)
        self.assertEqual(outside.read_text(), 'keep')

    def sandbox(self, docker_members=(), info='{}'):
        """A fake `docker` on PATH, a docker group, and engine commands that succeed and are recorded."""
        bin = self.root / 'bin'; bin.mkdir(exist_ok=True)
        for engine in ('docker', 'podman'):
            (bin / engine).write_text('#!/bin/sh\nexit 1\n'); (bin / engine).chmod(0o755)
        os.environ['PATH'] = str(bin)
        def run(args, **kwargs):
            self.calls.append(args)
            return subprocess.CompletedProcess(args, 0, info, '')
        for target, value in [('grp.getgrnam', lambda name: SimpleNamespace(gr_mem=list(docker_members))),
                              ('subprocess.run', run)]:
            p = patch(target, value); p.start(); self.addCleanup(p.stop)

    def test_policy_without_sandbox_is_unchanged(self):
        service, agent = installer.accounts()
        installer.setup_storage(self.directory, service, agent)
        # Byte for byte what every earlier release wrote.
        self.assertEqual((self.directory / 'storage.json').read_text(), json.dumps({
            'agent_uid': 1001, 'agent_gid': 1001, 'cache_dir': str(self.root / 'cache'),
            'cgroup_root': '/sys/fs/cgroup/system.slice/cloudroom.service/agents'}))
        self.assertEqual(self.calls, [])

    def test_sandbox_entry_is_written_after_the_image_builds_and_kept_on_reruns(self):
        self.sandbox()
        service, agent = installer.accounts()
        policy = self.directory / 'storage.json'
        installer.setup_storage(self.directory, service, agent)
        before = json.loads(policy.read_text())
        options = installer.sandbox_options(['--sandbox', 'docker', '--sandbox-memory', '2g', '--sandbox-cpus', '2',
                                             '--sandbox-pids', '1024'])
        installer.setup_storage(self.directory, service, agent, options)
        build = [str(installer.SANDBOX_ROOT / 'build.sh'), 'docker', 'cloudroom-sandbox:test', '1001', '1001', agent.pw_dir]
        self.assertEqual(self.calls, [['usermod', '--append', '--groups', 'docker', 'cloudroom'],
                                      ['runuser', '-u', 'cloudroom', '--', 'docker', 'info', '--format', '{{json .}}'],
                                      ['runuser', '-u', 'cloudroom', '--', *build]])
        entry = {'engine': 'docker', 'image': 'cloudroom-sandbox:test', 'memory': '2g', 'cpus': 2, 'pids': 1024,
                 'network': 'bridge'}
        self.assertEqual(json.loads(policy.read_text()), {**before, 'sandbox': entry})
        self.assertEqual(policy.stat().st_mode & 0o777, 0o600)
        saved = policy.read_bytes()
        installer.setup_storage(self.directory, service, agent)
        self.assertEqual(policy.read_bytes(), saved)
        installer.setup_storage(self.directory, service, agent, options)
        self.assertEqual(policy.read_bytes(), saved)
        # Without limits there are none; a new install writes the whole policy at once.
        fresh = self.root / 'fresh'
        installer.setup_storage(fresh, service, agent, installer.sandbox_options(['--sandbox', 'docker']))
        self.assertEqual(json.loads((fresh / 'storage.json').read_text()), {**before, 'sandbox': {
            'engine': 'docker', 'image': 'cloudroom-sandbox:test', 'network': 'bridge'}})

    def test_sandbox_is_refused_without_cgroups_or_a_usable_engine(self):
        self.sandbox(docker_members=['cloudroom'])
        service, agent = installer.accounts()
        policy = self.directory / 'storage.json'
        self.directory.mkdir()
        policy.write_text(json.dumps({'agent_uid': 1001, 'agent_gid': 1001, 'cache_dir': '/cache', 'cgroup_root': None,
                                      'agent_sudo': True}))
        before = policy.read_bytes()
        with self.assertRaisesRegex(installer.SandboxError, 'cgroup_root null'):
            installer.setup_storage(self.directory, service, agent, {'engine': 'docker'})
        self.assertEqual(policy.read_bytes(), before)
        self.assertEqual(self.calls, [])
        policy.unlink()
        with self.assertRaisesRegex(installer.SandboxError, 'rootless'):
            installer.setup_storage(self.directory, service, agent, {'engine': 'podman'})
        (self.root / 'bin/docker').unlink()
        with self.assertRaisesRegex(installer.SandboxError, 'docker is not installed'):
            installer.setup_storage(self.directory, service, agent, {'engine': 'docker'})
        self.assertFalse(policy.exists())
        self.assertNotIn('build.sh', str(self.calls))

    def test_sandbox_options_match_the_core_policy(self):
        self.assertIsNone(installer.sandbox_options([]))
        self.assertEqual(installer.sandbox_options(['--sandbox', 'podman', '--sandbox-cpus', '1.5']),
                         {'engine': 'podman', 'cpus': 1.5})
        for arguments in (['--sandbox'], ['--sandbox', 'lxc'], ['--sandbox-memory', '2g'],
                          ['--sandbox', 'docker', '--sandbox-memory', '2 g'], ['--sandbox', 'docker', '--sandbox-memory', '2gb'],
                          ['--sandbox', 'docker', '--sandbox-cpus', '0'], ['--sandbox', 'docker', '--sandbox-cpus', 'nan'],
                          ['--sandbox', 'docker', '--sandbox-cpus', 'x'], ['--sandbox', 'docker', '--sandbox-pids', '-1'],
                          ['--sandbox', 'docker', '--sandbox', 'podman'], ['--sandbox', 'docker', '--network', 'host']):
            with self.subTest(arguments=arguments), self.assertRaises(installer.SandboxError):
                installer.sandbox_options(arguments)


class SandboxImageTests(unittest.TestCase):
    """build.sh with a fake engine on PATH; building the image itself needs a working Docker or Podman."""
    def build(self, *arguments, engine=True, usable=True):
        with tempfile.TemporaryDirectory(prefix='cloudroom-sandbox-') as temporary:
            bin, log = Path(temporary), Path(temporary) / 'log'
            for tool in ('id', 'dirname'):
                (bin / tool).symlink_to(subprocess.run(['sh', '-c', f'command -v {tool}'], capture_output=True,
                                                       text=True, check=True).stdout.strip())
            if engine:
                (bin / 'docker').write_text(f'#!/bin/sh\n[ "$1" != info ] || exit {0 if usable else 1}\n'
                                            f'echo "$@" > {log}\n')
                (bin / 'docker').chmod(0o755)
            result = subprocess.run([str(Path(__file__).resolve().parents[1] / 'install/sandbox/build.sh'), *arguments],
                                    capture_output=True, text=True, env={'PATH': str(bin)})
            return result, log.read_text().split() if log.exists() else None

    def test_build_passes_the_agent_ids_and_fails_clearly(self):
        result, args = self.build('docker', 'cloudroom-sandbox:1.2.3', '1001', '1002')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(args, ['build', '--pull', '--tag', 'cloudroom-sandbox:1.2.3', '--build-arg', 'AGENT_UID=1001',
                                '--build-arg', 'AGENT_GID=1002', '--build-arg', 'AGENT_HOME=/home/cloudroom-agent',
                                str(Path(__file__).resolve().parents[1] / 'install/sandbox')])
        # The host's own agent home, so passwd in the container names the mounted one.
        result, args = self.build('docker', 'cloudroom-sandbox:1.2.3', '1001', '1002', '/srv/cloudroom/agent')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('AGENT_HOME=/srv/cloudroom/agent', args)
        result, _ = self.build('docker', 'cloudroom-sandbox:1.2.3', '1001', '1002', 'relative home')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('absolute path', result.stderr)
        for arguments, options, message in [
            (('docker', 'cloudroom-sandbox:1.2.3', '1001', '1002'), {'engine': False}, 'docker is not installed'),
            (('docker', 'cloudroom-sandbox:1.2.3', '1001', '1002'), {'usable': False}, 'cannot use it'),
            (('lxc', 'cloudroom-sandbox:1.2.3', '1001', '1002'), {}, 'docker or podman'),
            (('docker', '--rm', '1001', '1002'), {}, 'not an image tag'),
            (('docker', 'cloudroom-sandbox:1.2.3', '0', '1002'), {}, 'not root'),
            (('docker', 'cloudroom-sandbox:1.2.3', '1001'), {}, 'usage'),
        ]:
            with self.subTest(arguments=arguments, options=options):
                result, args = self.build(*arguments, **options)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertIsNone(args)


class AgentHomeTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('agent_home', Path(__file__).resolve().parents[1] / 'install/agent-home.py')
        self.setup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.setup)
        temporary = tempfile.TemporaryDirectory(prefix='cloudroom-agent-home-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.shell = SimpleNamespace(pw_name='operator', pw_uid=2001, pw_gid=2001, pw_dir=str(self.root / 'shell'))
        self.agent = SimpleNamespace(pw_name='cloudroom-agent', pw_uid=2002, pw_gid=2002, pw_dir=str(self.root / 'agent'))
        self.archive = self.root / 'archive'
        for home in (Path(self.shell.pw_dir), Path(self.agent.pw_dir)):
            for relative in ('.codex', '.pi/agent', '.local/bin'):
                (home / relative).mkdir(parents=True, exist_ok=True)
            for relative in ('.codex/auth.json', '.pi/agent/auth.json'):
                (home / relative).write_text(home.name + '-synthetic-login')
        for name in ('os.chown', 'os.fchown', 'os.setgroups', 'os.setegid', 'os.seteuid'):
            p = patch(name); p.start(); self.addCleanup(p.stop)
        p = patch.object(self.setup, 'shell_agents', return_value=[])
        self.processes = p.start(); self.addCleanup(p.stop)
        # Restore directory write bits so TemporaryDirectory can clean up on non-root hosts.
        self.addCleanup(lambda: [p.chmod(0o700) for p in self.root.rglob('*') if p.is_dir()])

    def test_retirement_preserves_history_conflicts_and_core_logins(self):
        shell, agent = Path(self.shell.pw_dir), Path(self.agent.pw_dir)
        (shell / '.codex/sessions').mkdir()
        (shell / '.codex/sessions/keep.jsonl').write_text('original conversation')
        (shell / '.codex/config.toml').write_text('model = "old"')
        (agent / '.codex/config.toml').write_text('model = "current"')
        (shell / '.pi/agent/AGENTS.md').write_text('shared instructions')
        (shell / '.local/bin/codex').write_text('old launcher')
        (shell / '.pi/agent/skills').symlink_to(self.root / 'outside')
        before = {p: p.read_bytes() for p in agent.rglob('*') if p.is_file()}
        preview = self.setup.retire(self.shell, self.agent, self.archive)
        self.assertEqual(preview['status'], 'ready')
        self.assertTrue((shell / '.codex/auth.json').exists())
        report = self.setup.retire(self.shell, self.agent, self.archive, apply=True)
        saved = self.archive / self.shell.pw_name
        self.assertEqual(report['conflicts'], 1)
        self.assertEqual(report['preserved_symlinks'], 1)
        self.assertEqual(report['copied_settings'], 1)
        self.assertEqual((saved / '.codex/sessions/keep.jsonl').read_text(), 'original conversation')
        self.assertEqual((saved / '.codex/auth.json').read_text(), 'shell-synthetic-login')
        self.assertEqual((saved / 'codex-launcher').read_text(), 'old launcher')
        self.assertEqual((agent / '.pi/agent/AGENTS.md').read_text(), 'shared instructions')
        for path, content in before.items():
            self.assertEqual(path.read_bytes(), content)
        for tool in ('codex', 'pi'):
            result = subprocess.run([str(shell / '.local/bin' / tool), 'login'], capture_output=True, text=True)
            self.assertEqual(result.returncode, 126)
            self.assertIn('Standalone cloud agents are disabled', result.stderr)
        self.setup.check(self.shell, self.agent)
        again = self.setup.retire(self.shell, self.agent, self.archive, apply=True)
        self.assertEqual(again['copied_settings'], 0)
        self.assertEqual((saved / 'codex-launcher').read_text(), 'old launcher')
        for path, content in before.items():
            self.assertEqual(path.read_bytes(), content)

    def test_snapshot_safe_archive_preserves_files_and_symlinks(self):
        source = self.root / 'source'
        source.mkdir()
        (source / 'history').write_text('keep all history')
        (source / 'link').symlink_to('history')
        saved = self.root / 'saved'
        with patch.object(Path, 'rename', side_effect=OSError(errno.EXDEV, 'cross mount')) as rename:
            self.setup.archive_move(source, saved)
            rename.assert_not_called()
        self.assertFalse(source.exists())
        self.assertEqual((saved / 'history').read_text(), 'keep all history')
        self.assertEqual(os.readlink(saved / 'link'), 'history')
        broken = self.root / 'broken'; broken.mkdir()
        (broken / 'original').write_text('preserve on failure')
        with patch.object(Path, 'rename', side_effect=OSError(errno.EXDEV, 'cross mount')), \
             patch.object(self.setup.shutil, 'copy2', side_effect=OSError('copy failed')):
            with self.assertRaises(self.setup.shutil.Error):
                self.setup.archive_move(broken, self.root / 'partial')
        self.assertEqual((broken / 'original').read_text(), 'preserve on failure')

    def test_running_shell_agent_and_symlink_abort_without_moving_data(self):
        self.processes.return_value = [123]
        with self.assertRaisesRegex(ValueError, 'still running'):
            self.setup.retire(self.shell, self.agent, self.archive, apply=True)
        self.assertFalse(self.archive.exists())
        self.processes.return_value = []
        path = Path(self.agent.pw_dir) / '.codex'
        path.rename(path.with_name('saved-codex'))
        path.symlink_to(path.with_name('saved-codex'))
        with self.assertRaisesRegex(ValueError, 'symlinks'):
            self.setup.retire(self.shell, self.agent, self.archive, apply=True)
        self.assertFalse(self.archive.exists())

    def test_recreated_credentials_fail_check_without_deleting_them(self):
        self.setup.retire(self.shell, self.agent, self.archive, apply=True)
        path = Path(self.shell.pw_dir) / '.codex'
        path.chmod(0o755)
        auth = path / 'auth.json'
        auth.write_text('unexpected-injected-login')
        with self.assertRaisesRegex(ValueError, 'competing'):
            self.setup.check(self.shell, self.agent)
        self.assertEqual(auth.read_text(), 'unexpected-injected-login')
        report = self.setup.retire(self.shell, self.agent, self.archive, apply=True)
        self.assertEqual((Path(report['archive']) / '.codex/auth.json').read_text(), 'unexpected-injected-login')
        self.assertEqual((self.archive / 'operator/.codex/auth.json').read_text(), 'shell-synthetic-login')
        self.assertFalse(auth.exists())
        self.setup.check(self.shell, self.agent)


class UpgradePreviewTests(unittest.TestCase):
    def test_only_self_hosted_servers_change_their_preview_command(self):
        spec = importlib.util.spec_from_file_location('updater', Path(__file__).resolve().parents[1] / 'install/update.py')
        update = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(update)
        with tempfile.TemporaryDirectory() as state:
            setup = Path(state) / 'previews/setup.json'
            setup.parent.mkdir()
            def command(store, saved):
                setup.unlink(missing_ok=True)
                if saved:
                    setup.write_text(json.dumps(saved))
                with patch.object(update, 'run') as run:
                    update.previews({'CLOUDROOM_STORE': store, 'CLOUDROOM_STATE_DIR': state})
                return run.call_args.args[2:]
            self.assertEqual(command('self-hosted', None), ('--tunnel', state))
            self.assertEqual(command('self-hosted', {'tunnel': True}), ('--tunnel', state))
            self.assertEqual(command('self-hosted', {'port': 22}), ('--tools-only', state))
            self.assertEqual(command('account-id', None), (state,))
            self.assertEqual(command('account-id', {'tunnel': True}), (state,))

    def test_upgrade_builds_the_new_sandbox_image_only_with_a_sandbox(self):
        spec = importlib.util.spec_from_file_location('updater', Path(__file__).resolve().parents[1] / 'install/update.py')
        update = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(update)
        with tempfile.TemporaryDirectory() as temp:
            temp = Path(temp)
            stage, root = temp / 'stage', temp / 'lib'
            (stage / 'install' / 'sandbox').mkdir(parents=True)
            root.mkdir()
            for name in update.SANDBOX_FILES:
                (stage / 'install' / 'sandbox' / name).write_text(name)
            policy = temp / 'storage.json'
            base = {'agent_uid': 1001, 'agent_gid': 1002, 'cgroup_root': '/sys/fs/cgroup/x'}
            policy.write_text(json.dumps(base))
            calls = []
            owner = (os.getuid(), os.getgid())
            with patch.object(update, 'ROOT', root), patch.object(update, 'POLICY', policy), \
                    patch.object(update, 'run', lambda *a, **_: calls.append(a)), \
                    patch.object(update, 'write', lambda path, data, mode: path.write_bytes(data)), \
                    patch.object(update.os, 'fchown', lambda *_: None), \
                    patch.object(update.pwd, 'getpwuid', lambda uid: SimpleNamespace(pw_dir=f'/srv/agent-{uid}')):
                manifest = {'version': '0.1.137'}
                self.assertIsNone(update.sandbox_image(stage, manifest))
                self.assertEqual(calls, [])
                policy.write_text(json.dumps({**base, 'sandbox': {'engine': 'docker', 'image': 'cloudroom-sandbox:0.1.136', 'pids': 512}}))
                policy.chmod(0o600)
                new = update.sandbox_image(stage, manifest)
                self.assertEqual(new['sandbox'], {'engine': 'docker', 'image': 'cloudroom-sandbox:0.1.137', 'pids': 512})
                self.assertEqual(calls, [('runuser', '-u', 'cloudroom', '--', str(root / 'sandbox' / 'build.sh'), 'docker',
                                          'cloudroom-sandbox:0.1.137', '1001', '1002', '/srv/agent-1001')])
                self.assertEqual((root / 'sandbox' / 'Dockerfile').read_text(), 'Dockerfile')
                update.write_policy(new)
                self.assertEqual(json.loads(policy.read_text()), new)
                self.assertEqual(policy.stat().st_mode & 0o777, 0o600)
                self.assertEqual((policy.stat().st_uid, policy.stat().st_gid), owner)
                # Already this release's image: nothing to build.
                calls.clear()
                update.sandbox_image(stage, manifest)
                self.assertEqual(calls, [])

    def test_upgrade_keeps_only_the_new_and_previous_sandbox_images(self):
        spec = importlib.util.spec_from_file_location('updater', Path(__file__).resolve().parents[1] / 'install/update.py')
        update = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(update)
        removed = []
        listed = 'localhost/cloudroom-sandbox:0.1.134\ncloudroom-sandbox:0.1.135\ncloudroom-sandbox:0.1.136\ncloudroom-sandbox:0.1.137\n'
        with patch.object(update, 'run', lambda *a, **_: listed), \
                patch.object(update.subprocess, 'run', lambda args, **_: removed.append(args[-1])):
            update.prune_images('docker', {'cloudroom-sandbox:0.1.137', 'cloudroom-sandbox:0.1.136'})
        self.assertEqual(removed, ['cloudroom-sandbox:0.1.134', 'cloudroom-sandbox:0.1.135'])

    def test_verify_waits_while_the_core_loads_history(self):
        spec = importlib.util.spec_from_file_location('updater', Path(__file__).resolve().parents[1] / 'install/update.py')
        update = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(update)
        def verify(ready_at, ticks, status=200, restarts=0):
            """Whether verify passed, and after how many seconds. Before `ready_at` the core accepts TCP but never replies."""
            clock = [0.0]
            def urlopen(request, timeout):
                if clock[0] + timeout < ready_at:
                    clock[0] += timeout
                    raise update.urllib.error.URLError(TimeoutError())
                clock[0] = max(clock[0], ready_at)  # The reply arrives while the probe waits.
                if status != 200:
                    raise update.urllib.error.HTTPError(request.full_url, status, 'no', {}, None)
                return SimpleNamespace(close=lambda: None)
            def sessions(*_):
                if clock[0] < ready_at or status != 200:
                    raise update.urllib.error.URLError('timed out')
                return {'runtime': {'ready': True}}, {}
            sleep = lambda s: clock.__setitem__(0, clock[0] + s)
            with patch.object(update.urllib.request, 'urlopen', urlopen), patch.object(update, 'sessions', sessions), \
                    patch.object(update, 'restarts', lambda: restarts), patch.object(update, 'api', lambda *_: {}), \
                    patch.object(update, 'run', lambda *_: '1'), patch.object(update, 'sha', lambda _: 'new'), \
                    patch.object(update, 'cpu_time', lambda: ('1', ticks(clock[0]))), \
                    patch.object(update.time, 'monotonic', lambda: clock[0]), patch.object(update.time, 'sleep', sleep):
                try:
                    update.verify({'CLOUDROOM_TOKEN': 'fake'}, {}, 'new', [], 0)
                except (OSError, RuntimeError):
                    return False, clock[0]
            return True, clock[0]
        busy, flat = int, lambda _: 5
        def within(result, passed, low, high):
            self.assertEqual(result[0], passed)
            self.assertTrue(low <= result[1] <= high, result)
        within(verify(0, flat), True, 0, 0)  # A quick core passes as before.
        within(verify(26 * 60, busy), True, 26 * 60, 27 * 60)  # A slow core that keeps working passes.
        within(verify(26 * 60, flat), False, 290, 300)  # A stalled core still fails at 300 s.
        within(verify(10 * 3600, busy), False, 7200, 7200)  # Busy forever stops at the limit.
        within(verify(0, busy, status=404), False, 300, 303)  # Any HTTP reply ends the extra time: main's 300 s.
        within(verify(99, busy, status=404), False, 300, 303)  # Also after the core worked first.
        within(verify(299.5, flat), True, 299.5, 299.5)  # A reply up to the deadline counts, as on main.
        within(verify(300.5, flat), False, 300, 300)
        within(verify(10 ** 6, lambda now: int(now * 100)), False, 7200, 7200)  # Sampling never passes the limit.
        within(verify(0, flat, restarts=1), False, 0, 0)  # A crash and automatic restart never pass.
        count = {'n': 1}  # A manual start resets the count from an earlier crash.
        with patch.object(update, 'run', lambda *a, **_: count.update(n=0) if 'start' in a else str(count['n'])):
            self.assertEqual(update.start(), 0)

if __name__ == '__main__':
    unittest.main()
