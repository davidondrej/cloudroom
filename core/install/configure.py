#!/usr/bin/env python3
"""Configure a preinstalled core from private JSON on stdin. Never log that JSON."""
import grp
import json
import math
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

CODE_ROOT = Path('/code')
CACHE_ROOT = Path('/var/cache/cloudroom-agent')
SANDBOX_ROOT = Path('/usr/local/lib/cloudroom/sandbox')


class SandboxError(ValueError):
    """A sandbox problem the administrator must fix. Its message holds no secret, so it is shown."""


def accounts():
    if os.geteuid() != 0:
        raise ValueError('Run as the provisioning administrator')
    service, agent = (pwd.getpwnam(name) for name in ('cloudroom', 'cloudroom-agent'))
    if (0 in (service.pw_uid, service.pw_gid, agent.pw_uid, agent.pw_gid)
            or service.pw_uid == agent.pw_uid or service.pw_gid == agent.pw_gid):
        raise ValueError('Separate unprivileged service and agent accounts are required')
    if os.getgrouplist('cloudroom-agent', agent.pw_gid) != [agent.pw_gid]:
        raise ValueError('Agent must have only its own primary group')
    return service, agent


def setup_storage(directory, service, agent, sandbox=None):
    """`sandbox` (from `sandbox_options`) adds or replaces the storage.json `sandbox` entry; None leaves it as it is."""
    policy = directory / 'storage.json'
    if not directory.is_absolute() or directory.is_symlink() or policy.is_symlink() or CACHE_ROOT.is_symlink():
        raise ValueError('Storage configuration paths must be absolute and not symlinks')
    directory.mkdir(mode=0o750, exist_ok=True)
    os.chown(directory, 0, service.pw_gid)
    directory.chmod(0o750)
    CACHE_ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chown(CACHE_ROOT, agent.pw_uid, agent.pw_gid)
    CACHE_ROOT.chmod(0o700)
    current = json.loads(policy.read_text()) if sandbox is not None and policy.exists() else None
    if sandbox is not None:
        # Core contains its own launches in the delegated cgroup beside the containers (Policy::load).
        if current is not None and current.get('cgroup_root') is None:
            raise SandboxError('A sandbox needs cgroups; this storage.json has cgroup_root null')
        entry = setup_sandbox(sandbox, service, agent)
        if current is not None and current.get('sandbox') == entry:
            return
        current = {**(current or default_policy(agent)), 'sandbox': entry}
        fd, temp = tempfile.mkstemp(dir=directory, prefix='.storage-')
        try:
            with os.fdopen(fd, 'w') as file:
                json.dump(current, file)
                file.flush(); os.fsync(file.fileno())
                os.fchown(file.fileno(), service.pw_uid, service.pw_gid)
            os.replace(temp, policy)
        finally:
            Path(temp).unlink(missing_ok=True)
    elif not policy.exists():
        with os.fdopen(os.open(policy, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'w') as file:
            json.dump(default_policy(agent), file)
            file.flush(); os.fsync(file.fileno())
            os.fchown(file.fileno(), service.pw_uid, service.pw_gid)


def default_policy(agent):
    return {'agent_uid': agent.pw_uid, 'agent_gid': agent.pw_gid,
            'cache_dir': str(CACHE_ROOT), 'cgroup_root': '/sys/fs/cgroup/system.slice/cloudroom.service/agents'}


def sandbox_options(arguments):
    """`--sandbox ENGINE [--sandbox-memory 2g] [--sandbox-cpus 2] [--sandbox-pids 1024]`, checked as Sandbox::validate
    checks them. None without `--sandbox`. A missing limit means none."""
    if len(arguments) % 2 or len(set(arguments[::2])) != len(arguments) // 2:
        raise SandboxError('Sandbox options take one value each')
    options = dict(zip(arguments[::2], arguments[1::2]))
    if set(options) - {'--sandbox', '--sandbox-memory', '--sandbox-cpus', '--sandbox-pids'}:
        raise SandboxError('Unknown option')
    if '--sandbox' not in options:
        if options:
            raise SandboxError('Sandbox limits need --sandbox')
        return None
    if options['--sandbox'] not in ('docker', 'podman'):
        raise SandboxError('--sandbox must be docker or podman')
    sandbox = {'engine': options['--sandbox']}
    if '--sandbox-memory' in options:
        if not re.fullmatch(r'[0-9]+[bkmgBKMG]?', options['--sandbox-memory']):
            raise SandboxError('--sandbox-memory takes a size such as 2g')
        sandbox['memory'] = options['--sandbox-memory']
    if '--sandbox-cpus' in options:
        try:
            cpus = float(options['--sandbox-cpus'])
        except ValueError:
            cpus = math.nan
        if not (math.isfinite(cpus) and cpus > 0):
            raise SandboxError('--sandbox-cpus takes a positive number')
        sandbox['cpus'] = int(cpus) if cpus.is_integer() else cpus
    if '--sandbox-pids' in options:
        if not re.fullmatch(r'[1-9][0-9]*', options['--sandbox-pids']) or int(options['--sandbox-pids']) >= 2 ** 32:
            raise SandboxError('--sandbox-pids takes a positive whole number')
        sandbox['pids'] = int(options['--sandbox-pids'])
    return sandbox


def setup_sandbox(sandbox, service, agent):
    """Lets the service account drive the engine, builds the image as that account, and returns the storage.json
    entry. Core uses the engine's CLI, so the engine must work for `cloudroom` without root."""
    engine = sandbox['engine']
    if not shutil.which(engine):
        raise SandboxError(f'{engine} is not installed')
    if engine == 'docker':
        # Core runs `docker` as the service account, which reaches the daemon only through the docker group. That
        # group is root on this machine; Core already holds root-equivalent capabilities (adr/0001), and agents
        # never get the socket (it is never mounted into a container).
        try:
            members = grp.getgrnam('docker').gr_mem
        except KeyError:
            raise SandboxError('Docker has no docker group; rootless Docker is not supported') from None
        if service.pw_name not in members:
            subprocess.run(['usermod', '--append', '--groups', 'docker', service.pw_name], check=True)
    # Podman needs the same trust set up by hand: rootless Podman maps the agent's UID to another one and puts
    # containers outside Core's view of cgroups, so `cloudroom` must reach the rootful service instead (podman.socket
    # with group access for cloudroom, and `remote = true` in cloudroom's containers.conf).
    as_service = ['runuser', '-u', service.pw_name, '--']
    check = subprocess.run([*as_service, engine, 'info', '--format', '{{json .}}'], cwd='/',
                           capture_output=True, text=True)
    if check.returncode != 0:
        raise SandboxError(f'{service.pw_name} cannot use {engine}; is it running?')
    if engine == 'podman' and json.loads(check.stdout).get('host', {}).get('security', {}).get('rootless', True):
        raise SandboxError('Podman is rootless for cloudroom; give it the rootful service as described in configure.py')
    image = f'cloudroom-sandbox:{installed_version()}'
    subprocess.run([*as_service, str(SANDBOX_ROOT / 'build.sh'), engine, image, str(agent.pw_uid), str(agent.pw_gid), agent.pw_dir],
                   cwd='/', check=True)
    return {'engine': engine, 'image': image, **{k: v for k, v in sandbox.items() if k != 'engine'}, 'network': 'bridge'}


def installed_version():
    # The binary is the only version source (ADR 0120); output is "cloudroom VERSION (COMMIT)".
    output = subprocess.run(['/usr/local/lib/cloudroom/cloudroom', '--version'], capture_output=True, text=True, check=True).stdout
    return output.split()[1]


def configure(data, directory=Path('/etc/cloudroom'), sandbox=None):
    if os.geteuid() != 0:
        raise ValueError('Run as the provisioning administrator')
    # apiUrl (ADR 0232) is where a new Core saves history; older setup requests don't send it.
    if not isinstance(data, dict) or set(data) - {'apiUrl'} != {'userId', 'coreToken', 'databaseUrl', 'release'}:
        raise ValueError('Unexpected setup fields')
    api = data.get('apiUrl')
    if api is not None and (not isinstance(api, str) or not api.startswith('https://') or api.endswith('/')
                            or any(ord(c) <= 32 or ord(c) == 127 or c in '?#@' for c in api)):
        raise ValueError('apiUrl must be an https:// URL without a trailing slash')
    owner, token, database, release = (data[k] for k in ('userId', 'coreToken', 'databaseUrl', 'release'))
    if not all(isinstance(v, str) for v in (owner, token, database, release)):
        raise ValueError('Setup fields must be strings')
    if any(any(ord(c) < 32 or ord(c) == 127 for c in value) for value in (owner, token, database, release)):
        raise ValueError('Invalid configuration value')
    if not owner.strip() or len(token) < 32 or not all(33 <= ord(c) < 127 for c in token):
        raise ValueError('A store name and a strong core token are required')
    connection = urlsplit(database)
    if (connection.scheme not in ('postgres', 'postgresql') or connection.fragment
            or not (connection.hostname or connection.path)):
        raise ValueError('A PostgreSQL connection URL is required')
    _ = connection.port  # Reject malformed ports before writing protected configuration.
    if installed_version() != release:
        raise ValueError('The requested release does not match this template')
    service, agent = accounts()
    path = directory / 'core.env'
    if not directory.is_absolute() or directory.is_symlink() or path.is_symlink():
        raise ValueError('Configuration paths must not be symlinks')
    directory.mkdir(mode=0o750, exist_ok=True)
    os.chown(directory, 0, service.pw_gid)
    directory.chmod(0o750)
    # Reruns never replace settings, rotate credentials, or restart existing workloads.
    if path.exists():
        previous = dict(line.split('=', 1) for line in path.read_text().splitlines() if '=' in line)
        if any(previous.get(k) != json.dumps(v, ensure_ascii=False) for k, v in {
            'CLOUDROOM_STORE': owner, 'CLOUDROOM_TOKEN': token, 'CLOUDROOM_DATABASE_URL': database
        }.items()):
            raise ValueError('Existing configuration differs; no changes made')
    else:
        settings = {
            'CLOUDROOM_STORE': owner, 'CLOUDROOM_TOKEN': token, 'CLOUDROOM_DATABASE_URL': database,
            'CLOUDROOM_LISTEN': os.environ.get('CLOUDROOM_LISTEN', '127.0.0.1:9840'), 'CLOUDROOM_ACCOUNT_HOME': agent.pw_dir,
            'CLOUDROOM_STATE_DIR': str(Path(service.pw_dir) / 'history'),
            'CLOUDROOM_STORAGE_POLICY': str(directory / 'storage.json'),
            **({'CLOUDROOM_API_URL': api} if api else {}),
        }
        if os.environ.get('CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP') == '1':
            settings['CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP'] = '1'
        if any(any(ord(c) < 32 or ord(c) == 127 for c in v) for v in settings.values()):
            raise ValueError('Invalid configuration value')
        fd, temp = tempfile.mkstemp(dir=directory, prefix='.core-')
        try:
            with os.fdopen(fd, 'w') as f:
                f.write(''.join(k + '=' + json.dumps(v, ensure_ascii=False) + '\n' for k, v in settings.items()))
                f.flush(); os.fsync(f.fileno())
            os.chown(temp, service.pw_uid, service.pw_gid)
            os.replace(temp, path)
        finally:
            Path(temp).unlink(missing_ok=True)
    workspaces = CODE_ROOT
    if workspaces.is_symlink():
        raise ValueError('/code must be a real directory')
    workspaces.mkdir(mode=0o700, exist_ok=True)
    os.chown(workspaces, agent.pw_uid, agent.pw_gid)
    workspaces.chmod(0o700)
    setup_storage(directory, service, agent, sandbox)
    subprocess.run(['systemctl', 'enable', '--now', 'cloudroom.service'], check=True)
    print('Core installed. Agent setup is still required.')


if __name__ == '__main__':
    try:
        # Sandbox options go last, after the mode and its directory (sandbox_options).
        first = next((i for i, a in enumerate(sys.argv) if a.startswith('--sandbox')), len(sys.argv))
        arguments, sandbox = sys.argv[1:first], sandbox_options(sys.argv[first:])
        if len(arguments) == 2 and arguments[0] == '--storage-only':
            setup_storage(Path(arguments[1]), *accounts(), sandbox)
            print('Disk policy configured. No quotas or filesystem settings changed.')
            if sandbox:
                print('Sessions run in their own containers. Restart Core if it runs: sudo systemctl restart cloudroom')
        else:
            raw = sys.stdin.buffer.read(16385)
            if len(raw) > 16384:
                raise ValueError('Setup input is too large')
            if len(arguments) > 1:
                raise ValueError('Use configure.py [protected-configuration-directory] [--sandbox docker|podman ...]')
            configure(json.loads(raw), Path(arguments[0]) if arguments else Path('/etc/cloudroom'), sandbox)
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
        # Native exceptions may include the database password; keep provider logs generic. Sandbox messages are ours.
        print('Core configuration failed. Inspect protected configuration and service status.', file=sys.stderr)
        if isinstance(error, SandboxError):
            print(error, file=sys.stderr)
        sys.exit(1)
