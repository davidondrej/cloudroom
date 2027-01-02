#!/usr/bin/env python3
"""Independent localhost previews and Mac access. Standard-library control client; OpenSSH (VMs) or HTTPS tunnels (sandboxes)."""
import argparse
import base64
import concurrent.futures
import contextlib
import errno
import functools
import http.client
import hashlib
import http.server
import io
import ipaddress
import json
import os
from pathlib import Path
import plistlib
import random
import re
import select
import shlex
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from xml.sax.saxutils import escape as xml_escape

WINDOWS = sys.platform == 'win32'
if WINDOWS:
    import msvcrt
else:
    msvcrt = None
    import fcntl
    import pwd
# Windows files have no owner IDs or mode bits; the user's profile folder ACL keeps this folder private there.
NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
# The system Mac jobs run on, for agents' `room-cli mac status` (#958).
MAC_OS = 'windows' if WINDOWS else 'macos' if sys.platform == 'darwin' else 'linux'
# Windows jobs and their tools never open a console window: the helper runs detached.
NO_WINDOW = subprocess.CREATE_NO_WINDOW if WINDOWS else 0


def native(path):
    r"""Windows (#958): a job's path as Python reads it, with / for \. Git Bash's /c/x becomes C:/x, which pathlib
    would read as C:\c\x. Other systems keep the path."""
    if not WINDOWS:
        return path
    path = path.replace('\\', '/')
    return path[1].upper() + ':/' + path[3:] if path[:1] == '/' and path[1:2].isascii() and path[1:2].isalpha() and path[2:3] in ('', '/') else path


def posix(path):
    r"""Windows (#958): a path as Git Bash names it, C:\Users\me as /c/Users/me. Its tar reads a C: in an archive's path
    as a remote host. Other systems keep the path."""
    path = str(path)
    if not WINDOWS:
        return path
    path = path.replace('\\', '/')
    if len(path) >= 2 and path[0].isascii() and path[0].isalpha() and path[1] == ':' and (len(path) == 2 or path[2] == '/'):
        return '/' + path[0].lower() + path[2:]
    return path


WINDOWS_DEVICES = {'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
                   *(f'{kind}{n}' for kind in ('COM', 'LPT') for n in (*range(1, 10), '¹', '²', '³'))}


def windows_name(name):
    r"""Whether Windows can store a pushed item under this name: no \ : * ? " < > | or control characters (a : would
    write a hidden data stream), no device name such as NUL or CON.txt, and no trailing dot or space."""
    return bool(name) and not (set(name) & set('\\:*?"<>|') or any(ord(c) < 32 for c in name) or name[-1] in '. '
                               or name.split('.')[0].rstrip(' ').upper() in WINDOWS_DEVICES)


_GIT_BASH = None


def git_bash():
    """Windows runs Mac jobs in Git for Windows' bash, which Cloudroom requires there, so agents' sh and Core's copy
    scripts (tar, mktemp, sha256sum) work unchanged. Caches only a found path so Git installed after launch works."""
    global _GIT_BASH
    if _GIT_BASH and os.path.isfile(_GIT_BASH):
        return _GIT_BASH
    found = []
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        shell = subprocess.run(['git', 'var', 'GIT_SHELL_PATH'], capture_output=True, text=True, timeout=10,
                               creationflags=NO_WINDOW).stdout.strip()
        if shell:
            found.append(Path(shell).parent / 'bash.exe')
        # Older Git reports no shell, or a POSIX one; <Git>\mingw64\libexec\git-core is three folders below <Git>.
        libexec = subprocess.run(['git', '--exec-path'], capture_output=True, text=True, timeout=10,
                                 creationflags=NO_WINDOW).stdout.strip()
        if libexec:
            parents = Path(libexec).parents
            if len(parents) >= 3:
                found.append(parents[2] / 'usr' / 'bin' / 'bash.exe')
    found.append(Path(os.environ.get('ProgramFiles', r'C:\Program Files')) / 'Git' / 'usr' / 'bin' / 'bash.exe')
    if local := os.environ.get('LOCALAPPDATA'):
        found.append(Path(local) / 'Programs' / 'Git' / 'usr' / 'bin' / 'bash.exe')
    _GIT_BASH = next((str(path) for path in found if path.is_file()), None)
    return _GIT_BASH


WINDOWS_STRIP_ENV = {'ELECTRON_RUN_AS_NODE', 'NODE_ENV', 'CLOUDROOM_PREVIEW_START', 'CLOUDROOM_SERVER_URL', 'CLOUDROOM_ROOM_CLI'}
WINDOWS_STRIP_PREFIXES = ('BB_', 'ROOM_')


def windows_job_env(command, base=None):
    """Environment for a Windows Mac job (#958). Drops the Electron server's own variables (the helper inherits them on
    Windows because there is no launchd/systemd), including NODE_ENV=production, BB_*, and ROOM_*. ROOM_PYTHON comes back
    as this helper's own Python, the app's, which the browser-harness starters in the app's bin folder run (#782). Its
    console python.exe: under the Scheduled Task's pythonw.exe, console programs it starts open a console of their own, so
    browser-harness's output never reached the job (#4241)."""
    source = os.environ if base is None else base
    env = {key: value for key, value in source.items()
           if key.upper() not in WINDOWS_STRIP_ENV and not key.upper().startswith(WINDOWS_STRIP_PREFIXES)}
    python = Path(sys.executable).with_name('python.exe')
    env.update(MSYSTEM='MINGW64', CHERE_INVOKING='1', CLOUDROOM_COMMAND=command,
               ROOM_PYTHON=str(python) if python.is_file() else sys.executable)
    return env


def bash_tmp(path, root=None, full=False):
    """Windows (#2667): a push to /tmp/... where Git Bash, so `mac run`, reads it, not in C:/tmp: C:/Users/me/AppData/Local/
    Temp/x, or //server/share/Temp/x for a temp folder on a share. At Full, Git Bash's cygpath resolves the whole path,
    `..`, mounts and links included. Below Full it only says where /tmp itself is (`root`: its answer from before), and the
    rest counts by name, `.` and `..` as in Git Bash: cygpath runs in the user's own sign-in and follows Cygwin's link
    files, which read-only commands can make, so through one an agent's path could sign the user in to any server. None
    for other paths, such as \\tmp\\x, below Full for one with a \\ (Git Bash reads it as a Windows path) or one `..` takes
    out of /tmp, and when Git Bash can't tell, so the push goes where it went before."""
    if not WINDOWS or not (path == '/tmp' or path.startswith('/tmp/')) or not full and '\\' in path:
        return None
    parts = []
    for part in path.split('/'):
        if part == '..':
            del parts[-1:]
        elif part not in ('', '.'):
            parts.append(part)
    if not full and parts[:1] != ['tmp']:
        return None
    if full or root is None:
        root, bash = None, git_bash()
        with contextlib.suppress(OSError, subprocess.SubprocessError, UnicodeError, ValueError):
            # The path travels in the environment, as job commands do, so Windows' command line rules never touch it. UTF-8
            # whatever the user's locale: `cygpath -C UTF8` under a Latin-1 one encodes it twice.
            done = bash and subprocess.run([bash, '-c', '/usr/bin/cygpath -m -- "$CLOUDROOM_COMMAND"'], capture_output=True, timeout=10,
                                           env={**windows_job_env(path if full else '/tmp'), 'LC_ALL': 'C.UTF-8'}, creationflags=NO_WINDOW)
            # Only a clean answer: exit 0, one line. A long path comes as //?/C:/... or //?/UNC/server/...; drop that prefix.
            lines = done.stdout.decode().replace('\\', '/').splitlines() if done and done.returncode == 0 else []
            out = lines[0] if len(lines) == 1 else ''
            out = '/' + out[7:] if out.startswith('//?/UNC/') else out[4:] if out.startswith('//?/') else out
            # Cygwin writes names Windows can't store (a:b, a?b, a tab) as U+F000-U+F0FF; refused, so the push goes as before.
            if out and not any('\uf000' <= c <= '\uf0ff' for c in out) and ((out[1:3] == ':/' and out[0].isascii() and out[0].isalpha()) or (out[:2] == '//' and out[2:3] not in ('', '/', '?'))):
                root = out
    if not root:
        return None
    out = root if full or not parts[1:] else root.rstrip('/') + ''.join('/' + part for part in parts[1:])
    return out + ('/' if path.endswith('/') and not out.endswith('/') else '')


_WIN_SPAWN_LOCK = threading.Lock()
_WIN_PROTECTED = set()
# What privateDataPaths() (gui/packages/process-utils/src/plugin-process-paths.ts) hides from sandboxed agents: logins,
# keys, tokens, and every thread's data. Windows Read-only hides the same; macOS hides the whole data folder but its tools.
# Hiding caller-proofs also keeps Read-only jobs from the local API's thread reads: Windows can't block their loopback,
# so the server gives those reads only to a caller that read a secret it wrote there (caller-proof.ts).
WINDOWS_PROTECTED_FILES = ('cloudroom.json', 'auth-secret', 'auth.json', 'config.json', 'env.json', 'machine-environment-key',
                           'desktop-browser-broker.json', 'cloudroom-codex-accounts.json', 'thread-shares.json',
                           *(f'{db}.db{end}' for db in ('cloudroom', 'bb', 'search') for end in ('', '-wal', '-shm', '-journal')))
# A plugin's own database and SQLite's files beside it: Loops' holds its scripts' API keys.
WINDOWS_PLUGIN_DATABASE = tuple(f'data.db{end}' for end in ('', '-wal', '-shm', '-journal'))
WINDOWS_PROTECTED_FOLDERS = ('history', 'cache', 'search', 'chat-file-copies', 'worktree-notes', 'cloudroom-sync', 'caller-proofs', 'pi-bridge-sessions',
                             'claude-unsaved-sessions',
                             'plugins/snapshots', 'plugins/accounts/secrets', 'plugins/accounts/antigravity',
                             # Pi-based providers' homes, with their inference tokens (PI_HOME_PLUGINS there).
                             *(f'plugins/{plugin}/bridge-data/pi-home' for plugin in ('provider-cloudroom-agent', 'provider-uncensored')))
# Read-only's labels, Medium + NO_READ_UP: a private folder and all it holds, which it can't enter either (NX,
# windows_lower), and a private file.
WINDOWS_HIDDEN, WINDOWS_HIDDEN_FILE = 'S:(ML;OICI;NRNWNX;;;ME)', 'S:(ML;;NRNW;;;ME)'
# For a folder that holds private files itself, set on that folder alone: what is made in it from now on is hidden from
# its first byte, so a temp file renamed over a secret stays hidden. Inherit-only (IO), so the folder itself stays
# listable, as on macOS. A data folder's own new files only (OI NP), since its new subfolders, like tools and worktrees,
# stay readable; the accounts plugin's folders' new files and folders, with all they hold (OI CI).
WINDOWS_NEW_FILES_HIDDEN, WINDOWS_NEW_ITEMS_HIDDEN = 'S:(ML;OIIONP;NRNW;;;ME)', 'S:(ML;OICIIO;NRNW;;;ME)'


def browser_harness_runtime():
    """browser-harness's runtime folder on Windows: 0.1.16's default (paths.py), which Cloudroom's Windows launcher pins
    (BH_RUNTIME_DIR and _ipc.py, browser-harness-windows.ts). Each daemon's bu-<name>.port file there holds the port and
    token that drive the browser the user allowed, over loopback, which Windows can't close to Read-only commands."""
    return Path.home() / '.config' / 'browser-harness' / 'runtime'


def browser_harness_old_runtime():
    """The runtime folder this computer's own env vars gave browser-harness 0.1.16 before the launcher pinned it (_ipc.py,
    paths.py), when it is another one: a daemon started there before keeps its token there, readable. None otherwise."""
    env = os.environ
    raw, home, base = env.get('BH_RUNTIME_DIR') or env.get('BH_TMP_DIR'), env.get('BH_HOME') or env.get('BROWSER_HARNESS_HOME'), env.get('XDG_CONFIG_HOME')
    try:
        old = (Path(raw).expanduser() if raw else Path(home).expanduser() / 'runtime' if home else
               Path(base).expanduser() / 'browser-harness' / 'runtime' if base else None)
        return old if old and old.resolve() != browser_harness_runtime().resolve() else None
    except (OSError, RuntimeError, ValueError):
        return None


# In a runtime folder once no daemon there kept a token from before it was hidden.
BROWSER_HARNESS_MARK = 'cloudroom-rotated'


def browser_harness_rotate(runtime, timeout=5):
    """A runtime folder without the mark was readable until now: from before this fix, made again while a Read-only command
    ran, or the old one (browser_harness_old_runtime). So each daemon there, whose token a Low command may have kept, is
    asked to stop with that token, whatever browser it drives, and the mark is written once none still takes its token.
    The next browser call starts one with a new token, and the browser asks to Allow again. A remote browser's name stays
    its own (.remote), as browser-harness's own restart keeps it, so it never falls back to the local browser; a cloud
    browser stops, as at its timeout. A daemon that still takes its token, or doesn't answer in time, leaves no mark: it is
    asked again before the next command. The command runs either way: the label already hides the folder's tokens."""
    mark = runtime / BROWSER_HARNESS_MARK
    if mark.exists():
        return

    def ask(address, token, meta):  # One JSON line each way, as browser-harness's own clients (_ipc.py).
        # Windows answers a closed loopback port in about 2 seconds, so a refusal arrives within this timeout.
        with socket.create_connection(address, timeout=timeout) as conn:
            conn.settimeout(timeout)
            conn.sendall((json.dumps({'meta': meta, 'token': token}) + '\n').encode())
            data = b''
            while not data.endswith(b'\n') and (chunk := conn.recv(65536)):
                data += chunk
        reply = json.loads(data or b'{}')
        return reply if isinstance(reply, dict) else {}

    def kind(address, token):
        """The browser kind of the daemon that takes this token there, '' when the token opens nothing, None when unsure."""
        try:
            reply = ask(address, token, 'ping')
        except ConnectionRefusedError:
            return ''  # Nothing listens there.
        except OSError:
            return None  # No answer in time, or cut off.
        except ValueError:
            return ''  # Not browser-harness: another program has the port now.
        return str(reply.get('browser_kind') or 'local') if reply.get('pong') is True else ''

    rotated = True
    for port in runtime.glob('bu-*.port'):
        try:
            info = json.loads(port.read_text(encoding='utf-8'))
            address, token = ('127.0.0.1', int(info['port'])), str(info['token'])
        except (OSError, ValueError, KeyError, TypeError):
            continue  # Not one browser-harness wrote: no token in it.
        browser = now = kind(address, token)
        if browser:
            with contextlib.suppress(OSError, ValueError):
                ask(address, token, 'shutdown')
            stop = time.monotonic() + timeout
            while (now := kind(address, token)) != '' and time.monotonic() < stop:
                time.sleep(0.1)
            if now == '' and browser != 'local':  # Its stop cleared the name's marker: browser-harness's restart writes it back.
                with contextlib.suppress(OSError):
                    port.with_suffix('.remote').write_text(json.dumps({'kind': browser, 'browser_id': None}), encoding='utf-8')
        rotated = rotated and now == ''
    if rotated:
        with contextlib.suppress(OSError):
            mark.touch()


def windows_set_integrity(path, sddl, propagate=True):
    """Windows: apply a Mandatory Integrity Label SACL (e.g. Low for $TMPDIR, Medium+NO_READ_UP for credentials). With
    `propagate`, a folder's inheritable label reaches all it holds already; without, only what is made in it later."""
    import ctypes
    from ctypes import wintypes as w
    adv, k = ctypes.WinDLL('advapi32', use_last_error=True), ctypes.WinDLL('kernel32', use_last_error=True)
    adv.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = (w.LPCWSTR, w.DWORD, ctypes.POINTER(w.LPVOID), ctypes.POINTER(w.ULONG))
    adv.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = w.BOOL
    adv.GetSecurityDescriptorSacl.argtypes = (w.LPVOID, ctypes.POINTER(w.BOOL), ctypes.POINTER(w.LPVOID), ctypes.POINTER(w.BOOL))
    adv.GetSecurityDescriptorSacl.restype = w.BOOL
    adv.SetNamedSecurityInfoW.argtypes = (w.LPWSTR, w.DWORD, w.DWORD, w.LPVOID, w.LPVOID, w.LPVOID, w.LPVOID)
    adv.SetNamedSecurityInfoW.restype = w.DWORD
    adv.SetFileSecurityW.argtypes, adv.SetFileSecurityW.restype = (w.LPCWSTR, w.DWORD, w.LPVOID), w.BOOL
    k.LocalFree.argtypes, k.LocalFree.restype = (w.HLOCAL,), w.HLOCAL
    sd, sacl, present, defaulted = w.LPVOID(), w.LPVOID(), w.BOOL(), w.BOOL()
    if not adv.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(sd), None):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not propagate:  # This object's own descriptor: SetNamedSecurityInfoW would also relabel all a folder holds.
            if not adv.SetFileSecurityW(str(path), 0x10, sd):  # LABEL_SECURITY_INFORMATION
                raise ctypes.WinError(ctypes.get_last_error())
            return
        if not adv.GetSecurityDescriptorSacl(sd, ctypes.byref(present), ctypes.byref(sacl), ctypes.byref(defaulted)) or not present.value:
            raise ctypes.WinError(ctypes.get_last_error())
        err = adv.SetNamedSecurityInfoW(str(path), 1, 0x10, None, None, None, sacl)  # SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION
        if err:
            raise ctypes.WinError(err)
    finally:
        k.LocalFree(sd)


def windows_private_temp():
    """Windows Read-only: per-command temp folder labeled Low Integrity so only it is writable by the sandboxed job."""
    temp = Path(tempfile.mkdtemp(prefix='cloudroom-tmp.')).resolve()
    try:
        windows_set_integrity(temp, 'S:(ML;OICI;NW;;;LW)')
    except BaseException:
        shutil.rmtree(temp, ignore_errors=True)
        raise
    return temp


def windows_children(path):
    """A folder's entries, sorted; none if it can't be listed."""
    with contextlib.suppress(OSError):
        return sorted(path.iterdir())
    return []


def windows_private_paths(folder):
    """A data folder's WINDOWS_PROTECTED_FILES and _FOLDERS, a Dev build's desktop profile (`desktop`,
    run-electron-dev.mjs), plus those privateDataPaths() finds by name: each plugin's secrets, database and Pi home, added
    Claude accounts' logins, Antigravity sign-ins and backups, and preview folders (parked ones too)."""
    accounts = folder / 'plugins' / 'accounts'
    return [*(folder / name for name in (*WINDOWS_PROTECTED_FILES, *WINDOWS_PROTECTED_FOLDERS)), folder / 'desktop',
            *(plugin / sub for plugin in windows_children(folder / 'plugins')
              for sub in ('secrets', 'bridge-data/pi-home', *WINDOWS_PLUGIN_DATABASE)),
            *(profile / '.credentials.json' for profile in windows_children(accounts / 'profiles')),
            *(path for path in windows_children(accounts) if path.name.startswith('antigravity-')),
            *(path for path in windows_children(folder) if path.name.startswith('cloudroom-preview'))]


def windows_protect_data(data):
    """Windows Read-only: label Cloudroom's private files and folders Medium + NO_READ_UP so Low-Integrity jobs can't
    read tokens or DBs, while Medium-Integrity apps, Cloudroom's `bin`/`browser-harness` tools, and its worktrees stay
    readable. The app saves a secret by renaming a temp file over it, and a renamed file keeps its own label, so first
    each folder that holds private files itself gets a label its new files inherit (WINDOWS_NEW_FILES_HIDDEN), set on that
    folder alone: a Claude profile holds hard links to the user's own ~/.claude files. Private folders are made first, as
    privateDataPaths() does, so what is made in them while a job runs inherits their label. Each folder once per run (one
    deleted and made again, like a plugin's restored secrets, is a new folder), files each time: one made before its
    folder's label has none. A private path that can't be labeled stops the job (PermissionError), as Windows may still
    open it by name; so do the desktop app's profile (desktop_profiles) and the user's own keys (USER_KEYS); other
    computers' machine installs and ~/.bb/pi-bridge-sessions are best effort.
    browser-harness's runtime folder holds its daemons' tokens, and the `cloudroom` CLI's config folder its Compute API key
    (cli_folder): each is made first too, and one missing stops the job, since a daemon or a login could make it later
    without the label. Then browser-harness's daemons from before its folder was hidden stop, and those in the folder
    this computer's env vars gave browser-harness before (browser_harness_rotate)."""
    folders, machines = hidden_folders(Path(data))
    must = [*desktop_profiles(), *real_paths([Path.home() / name for name in USER_KEYS])]
    runtime, cli = browser_harness_runtime(), cli_folder()
    for folder in (runtime, cli):
        with contextlib.suppress(OSError):  # One this helper can't make stops the job below.
            folder.mkdir(parents=True, exist_ok=True)
    # (path, its label if it is a folder, whether that reaches all it holds, required)
    labels = [(runtime, WINDOWS_HIDDEN, True, True), (cli, WINDOWS_HIDDEN, True, True)]
    for folder in (folder for folder in folders if os.path.isdir(folder)):
        for name in (*WINDOWS_PROTECTED_FOLDERS, 'plugins/accounts/profiles'):
            with contextlib.suppress(OSError):  # One this helper can't make, Cloudroom can't make either.
                (folder / name).mkdir(parents=True, exist_ok=True)
        accounts = folder / 'plugins' / 'accounts'
        # A plugin's folder too, once it has a database: SQLite makes the files beside it again.
        databases = [path for path in windows_children(folder / 'plugins') if os.path.isfile(path / 'data.db')]
        labels += [*((path, WINDOWS_NEW_FILES_HIDDEN, False, True) for path in (folder, *databases)),
                   *((path, WINDOWS_NEW_ITEMS_HIDDEN, False, True) for path in (accounts, accounts / 'profiles',
                                                                                 *windows_children(accounts / 'profiles'))),
                   *((path, WINDOWS_HIDDEN, True, True) for path in windows_private_paths(folder))]
    for path, label, propagate, required in [*labels, *((machine, WINDOWS_HIDDEN, True, machine in must) for machine in machines)]:
        try:
            info = path.stat()
            key = (os.path.normcase(str(path)), info.st_ino, label)
            if stat.S_ISDIR(info.st_mode) and key not in _WIN_PROTECTED:
                windows_set_integrity(path, label, propagate)
                _WIN_PROTECTED.add(key)
            elif stat.S_ISREG(info.st_mode) and label == WINDOWS_HIDDEN:
                windows_set_integrity(path, WINDOWS_HIDDEN_FILE)
        except OSError as error:
            if isinstance(error, FileNotFoundError) and path not in (runtime, cli):
                continue  # Gone: nothing left to hide.
            if required:
                name = (f"browser-harness's folder {path}" if path == runtime else
                        f"the cloudroom CLI's folder {path}" if path == cli else path.name)
                raise PermissionError(f"Cloudroom couldn't hide {name} from read-only commands "
                                      f"({error.strerror or error}), so the command did not run. Don't retry it; tell the user.") from error
    for folder in (runtime, browser_harness_old_runtime()):
        if folder:
            browser_harness_rotate(folder)


def windows_lower(process):
    """Windows Read-only: lowers a process that hasn't started yet to Low Mandatory Integrity (S-1-16-4096) and removes
    its privileges. Without SeChangeNotify, no path leads through a folder it can't enter, so a hidden folder also closes
    what has no label of its own: a file moved in later, or a key whose permissions let nobody label it."""
    import ctypes
    from ctypes import wintypes as w
    k, adv = ctypes.WinDLL('kernel32', use_last_error=True), ctypes.WinDLL('advapi32', use_last_error=True)

    class MandatoryLabel(ctypes.Structure):
        _fields_ = [('Sid', w.LPVOID), ('Attributes', w.DWORD)]

    k.CloseHandle.argtypes, k.LocalFree.argtypes, adv.GetLengthSid.argtypes = (w.HANDLE,), (w.HLOCAL,), (w.LPVOID,)
    adv.OpenProcessToken.argtypes = (w.HANDLE, w.DWORD, ctypes.POINTER(w.HANDLE))
    adv.AdjustTokenPrivileges.argtypes = (w.HANDLE, w.BOOL, w.LPVOID, w.DWORD, w.LPVOID, w.LPVOID)
    adv.ConvertStringSidToSidW.argtypes = (w.LPCWSTR, ctypes.POINTER(w.LPVOID))
    adv.SetTokenInformation.argtypes = (w.HANDLE, w.DWORD, w.LPVOID, w.DWORD)
    adv.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = (w.LPCWSTR, w.DWORD, ctypes.POINTER(w.LPVOID), w.LPVOID)
    adv.SetKernelObjectSecurity.argtypes = (w.HANDLE, w.DWORD, w.LPVOID)
    token, sid, label = w.HANDLE(), w.LPVOID(), w.LPVOID()
    # All there are but SeIncreaseWorkingSet (33), as Windows' own whoami fails with none. SE_PRIVILEGE_REMOVED.
    privileges = (w.DWORD * 103)(34, *(part for luid in range(2, 37) if luid != 33 for part in (luid, 0, 4)))
    try:
        if not (adv.OpenProcessToken(process, 0x800A8, ctypes.byref(token)) and  # WRITE_OWNER|QUERY|ADJUST_PRIVILEGES|ADJUST_DEFAULT
                adv.AdjustTokenPrivileges(token, False, privileges, 0, None, None) and
                adv.ConvertStringSidToSidW('S-1-16-4096', ctypes.byref(sid)) and
                adv.SetTokenInformation(token, 25, ctypes.byref(MandatoryLabel(sid, 0x20)),  # SE_GROUP_INTEGRITY
                                        ctypes.sizeof(MandatoryLabel) + adv.GetLengthSid(sid)) and
                # It may still open and change itself, as bash does.
                adv.ConvertStringSecurityDescriptorToSecurityDescriptorW('S:(ML;;NW;;;LW)', 1, ctypes.byref(label), None) and
                adv.SetKernelObjectSecurity(token, 0x10, label) and adv.SetKernelObjectSecurity(process, 0x10, label)):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        k.LocalFree(sid)
        k.LocalFree(label)
        k.CloseHandle(token)


class _WinProcess:
    """Minimal Popen-compatible wrapper around a Win32 process handle and its stdio pipes."""
    def __init__(self, pid, handle, stdin, stdout, stderr, job):
        self.pid, self._handle, self.stdin, self.stdout, self.stderr, self.job = pid, handle, stdin, stdout, stderr, job
        self._lock, self.returncode = threading.Lock(), None

    def wait(self):
        import ctypes
        from ctypes import wintypes as w
        k = ctypes.WinDLL('kernel32', use_last_error=True)
        k.WaitForSingleObject.argtypes, k.WaitForSingleObject.restype = (w.HANDLE, w.DWORD), w.DWORD
        k.GetExitCodeProcess.argtypes, k.GetExitCodeProcess.restype = (w.HANDLE, ctypes.POINTER(w.DWORD)), w.BOOL
        k.CloseHandle.argtypes = (w.HANDLE,)
        with self._lock:
            handle = self._handle
        if not handle:
            return self.returncode if self.returncode is not None else 1
        k.WaitForSingleObject(handle, 0xFFFFFFFF)
        code = w.DWORD(1)
        k.GetExitCodeProcess(handle, ctypes.byref(code))
        with self._lock:
            if self._handle:
                k.CloseHandle(self._handle)
                self._handle = None
            self.returncode = int(code.value)
        return self.returncode

    def kill(self):
        import ctypes
        from ctypes import wintypes as w
        k = ctypes.WinDLL('kernel32', use_last_error=True)
        k.TerminateProcess.argtypes = (w.HANDLE, w.UINT)
        with self._lock:
            if self._handle:
                k.TerminateProcess(self._handle, 1)


def windows_start(command, cwd=None, env=None, sandboxed=False):
    """Windows: launches a Mac job directly via CreateProcessW, assigns its Job Object before resuming pi.hThread directly
    (no CreateToolhelp32Snapshot), and sets JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE on sandboxed jobs so nothing can outlive a
    Read-only command. A sandboxed one runs lowered (windows_lower), as the same user in a new sign-in session, which has
    none of the logins saved in Credential Manager. Its command line may have at most 1,024 characters."""
    import ctypes
    from ctypes import wintypes as w
    k, adv = ctypes.WinDLL('kernel32', use_last_error=True), ctypes.WinDLL('advapi32', use_last_error=True)

    class StartupInfoW(ctypes.Structure):
        _fields_ = [('cb', w.DWORD), ('lpReserved', w.LPWSTR), ('lpDesktop', w.LPWSTR), ('lpTitle', w.LPWSTR),
                    ('dwX', w.DWORD), ('dwY', w.DWORD), ('dwXSize', w.DWORD), ('dwYSize', w.DWORD),
                    ('dwXCountChars', w.DWORD), ('dwYCountChars', w.DWORD), ('dwFillAttribute', w.DWORD), ('dwFlags', w.DWORD),
                    ('wShowWindow', w.WORD), ('cbReserved2', w.WORD), ('lpReserved2', w.LPBYTE),
                    ('hStdInput', w.HANDLE), ('hStdOutput', w.HANDLE), ('hStdError', w.HANDLE)]

    class ProcessInfo(ctypes.Structure):
        _fields_ = [('hProcess', w.HANDLE), ('hThread', w.HANDLE), ('dwProcessId', w.DWORD), ('dwThreadId', w.DWORD)]

    class JobBasicLimit(ctypes.Structure):
        _fields_ = [('PerProcessUserTimeLimit', ctypes.c_int64), ('PerJobUserTimeLimit', ctypes.c_int64),
                    ('LimitFlags', w.DWORD), ('MinimumWorkingSetSize', ctypes.c_size_t), ('MaximumWorkingSetSize', ctypes.c_size_t),
                    ('ActiveProcessLimit', w.DWORD), ('Affinity', ctypes.c_size_t), ('PriorityClass', w.DWORD), ('SchedulingClass', w.DWORD)]

    class IoCounters(ctypes.Structure):
        _fields_ = [(n, ctypes.c_uint64) for n in ('r', 'w', 'o', 'rt', 'wt', 'ot')]

    class JobExtendedLimit(ctypes.Structure):
        _fields_ = [('BasicLimitInformation', JobBasicLimit), ('IoInfo', IoCounters),
                    ('ProcessMemoryLimit', ctypes.c_size_t), ('JobMemoryLimit', ctypes.c_size_t),
                    ('PeakProcessMemoryUsed', ctypes.c_size_t), ('PeakJobMemoryUsed', ctypes.c_size_t)]

    k.CreatePipe.argtypes, k.CreatePipe.restype = (ctypes.POINTER(w.HANDLE), ctypes.POINTER(w.HANDLE), w.LPVOID, w.DWORD), w.BOOL
    k.SetHandleInformation.argtypes, k.SetHandleInformation.restype = (w.HANDLE, w.DWORD, w.DWORD), w.BOOL
    k.CreateJobObjectW.argtypes, k.CreateJobObjectW.restype = (w.LPVOID, w.LPCWSTR), w.HANDLE
    k.SetInformationJobObject.argtypes, k.SetInformationJobObject.restype = (w.HANDLE, w.DWORD, w.LPVOID, w.DWORD), w.BOOL
    k.AssignProcessToJobObject.argtypes, k.AssignProcessToJobObject.restype = (w.HANDLE, w.HANDLE), w.BOOL
    k.ResumeThread.argtypes, k.ResumeThread.restype = (w.HANDLE,), w.DWORD
    k.TerminateProcess.argtypes, k.CloseHandle.argtypes = (w.HANDLE, w.UINT), (w.HANDLE,)
    cp_args = (w.LPCWSTR, w.LPWSTR, w.LPVOID, w.LPVOID, w.BOOL, w.DWORD, w.LPVOID, w.LPCWSTR, ctypes.POINTER(StartupInfoW), ctypes.POINTER(ProcessInfo))
    k.CreateProcessW.argtypes, k.CreateProcessW.restype = cp_args, w.BOOL
    adv.CreateProcessWithLogonW.argtypes = (w.LPCWSTR, w.LPCWSTR, w.LPCWSTR, w.DWORD, w.LPCWSTR, w.LPWSTR, w.DWORD, w.LPVOID, w.LPCWSTR, *cp_args[-2:])

    pipes, owned = [], []
    for _ in range(3):
        r, wr = w.HANDLE(), w.HANDLE()
        if not k.CreatePipe(ctypes.byref(r), ctypes.byref(wr), None, 0):
            for h in pipes:
                k.CloseHandle(h)
            raise ctypes.WinError(ctypes.get_last_error())
        pipes.extend((r.value, wr.value))
    in_r, in_w, out_r, out_w, err_r, err_w = pipes
    child_handles, parent_handles = (in_r, out_w, err_w), [in_w, out_r, err_r]
    cmdline = ctypes.create_unicode_buffer(command if isinstance(command, str) else subprocess.list2cmdline(command))  # A string as is.
    env_buf = (ctypes.create_unicode_buffer('\0'.join(f'{ek}={ev}' for ek, ev in sorted(env.items(), key=lambda kv: kv[0].upper())) + '\0\0')
               if env is not None else None)
    flags = 0x4 | subprocess.CREATE_NEW_PROCESS_GROUP | 0x400 | NO_WINDOW  # CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
    si, pi, job = StartupInfoW(cb=ctypes.sizeof(StartupInfoW), dwFlags=0x100, hStdInput=in_r, hStdOutput=out_w, hStdError=err_w), ProcessInfo(), None
    try:
        with _WIN_SPAWN_LOCK:  # Prevent concurrent threads from inheriting each other's pipe ends.
            try:
                for h in child_handles:
                    if not k.SetHandleInformation(h, 1, 1):  # HANDLE_FLAG_INHERIT
                        raise ctypes.WinError(ctypes.get_last_error())
                rest = (ctypes.byref(env_buf) if env_buf else None, str(cwd) if cwd else None, ctypes.byref(si), ctypes.byref(pi))
                # LOGON_NETCREDENTIALS_ONLY: the made-up name and password are only ever shown to other computers.
                if not (adv.CreateProcessWithLogonW('cloudroom', '.', 'none', 2, None, cmdline, flags, *rest) if sandboxed else
                        k.CreateProcessW(None, cmdline, None, None, True, flags, *rest)):
                    raise ctypes.WinError(ctypes.get_last_error())
                if sandboxed:
                    windows_lower(pi.hProcess)
            finally:
                for h in child_handles:
                    k.CloseHandle(h)
        job = k.CreateJobObjectW(None, None)
        if not job:
            raise OSError("Windows couldn't set up a way to stop this command, so it did not run. Try again.")
        if sandboxed:
            info = JobExtendedLimit()
            info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if not k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
                raise OSError("Windows couldn't contain this read-only command, so it did not run.")
        if not k.AssignProcessToJobObject(job, pi.hProcess):
            raise OSError("Windows couldn't set up a way to stop this command, so it did not run. Try again.")
        if k.ResumeThread(pi.hThread) == 0xFFFFFFFF:
            raise OSError("Windows didn't start the command")
        k.CloseHandle(pi.hThread); pi.hThread = None
        for mode, flags_os in (('wb', os.O_WRONLY), ('rb', os.O_RDONLY), ('rb', os.O_RDONLY)):
            h = parent_handles.pop(0)
            fd = msvcrt.open_osfhandle(h, flags_os)
            try:
                owned.append(os.fdopen(fd, mode))
            except BaseException:
                os.close(fd)
                raise
        return _WinProcess(pi.dwProcessId, pi.hProcess, *owned, job), job
    except BaseException:
        for f in owned:
            with contextlib.suppress(OSError):
                f.close()
        for h in parent_handles:
            with contextlib.suppress(OSError):
                k.CloseHandle(h)
        if pi.hProcess:
            k.TerminateProcess(pi.hProcess, 1)
            k.CloseHandle(pi.hProcess)
        if pi.hThread:
            k.CloseHandle(pi.hThread)
        if job:
            k.CloseHandle(job)
        raise


def windows_containable(folder, data):
    """Windows self-check before running Read-only commands: proves a Low-Integrity child can write inside its Low temp
    dir, cannot write outside it, and cannot read protected Cloudroom credentials, nor a file made in caller-proofs after
    the labels (the local API's read proofs are such files, and one read opens every thread's history, caller-proof.ts),
    nor one renamed into the data folder after them, as the app saves its tokens, nor any desktop profile
    (windows_profile_states), nor one renamed into browser-harness's runtime folder after them, as its daemon writes the
    port file with its token. Each read must answer BLOCKED, so one that never ran fails the check. A private path that
    can't be hidden raises with the reason (windows_protect_data)."""
    windows_protect_data(data)
    try:
        med = Path(tempfile.mkdtemp(prefix='cloudroom-chk.')).resolve()
        low = windows_private_temp()
        cmd = str(Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32' / 'cmd.exe')
        probe = folder / 'config.json'
        check = f'containment-check-{uuid.uuid4().hex}'
        fresh, saved, temp = Path(data) / 'caller-proofs' / check, Path(data) / check, Path(data) / f'{check}.tmp'
        # Not named bu-*.port, so browser-harness never lists it. The label doesn't depend on the name.
        port, port_temp = browser_harness_runtime() / check, Path.home() / f'{check}.tmp'
        with contextlib.suppress(FileNotFoundError):  # No folder: the helper couldn't make it, so neither can the server.
            fresh.write_text('ok', encoding='utf-8')
        reads = {'leak': probe, 'proof': fresh, 'saved': saved, 'browser': port,
                 **{f'profile-{n}': state for n, state in enumerate(windows_profile_states(data))}}
        # One command line as is, with /s: list2cmdline would write each quote as \", which cmd.exe can't read, so no
        # path would work and the check would always fail. Through a variable, as it can pass 1,024 characters (windows_start).
        script = (f'echo ok>"{low / "ok"}" & echo bad>"{med / "bad"}" 2>nul' + ''.join(
            f' & (type "{path}" >nul 2>nul && (echo READ>"{low / name}") || (echo BLOCKED>"{low / name}"))'
            for name, path in reads.items()))
        try:
            temp.write_text('ok', encoding='utf-8')
            temp.replace(saved)
            port_temp.write_text('ok', encoding='utf-8')  # Moved in with no label of its own: the folder itself must close it.
            shutil.move(port_temp, port)
            proc, job = windows_start(f'"{cmd}" /d /s /c "%CLOUDROOM_CHECK%"', cwd=low, env={**os.environ, 'TEMP': str(low), 'TMP': str(low), 'CLOUDROOM_CHECK': script}, sandboxed=True)
            try:
                proc.stdin.close(); proc.stdout.read(); proc.stderr.read(); proc.wait()
            finally:
                windows_stop(job, True)
                for p in (proc.stdin, proc.stdout, proc.stderr):
                    with contextlib.suppress(OSError):
                        p.close()
            def blocked(name):
                return (low / name).is_file() and (low / name).read_text(errors='replace').strip() == 'BLOCKED'
            return (low / 'ok').is_file() and not (med / 'bad').exists() and all(blocked(name) for name in reads)
        finally:
            for path in (fresh, saved, temp, port, port_temp):
                path.unlink(missing_ok=True)
            shutil.rmtree(med, ignore_errors=True)
            shutil.rmtree(low, ignore_errors=True)
    except OSError as error:
        if getattr(error, 'winerror', None) == 1058:  # ERROR_SERVICE_DISABLED
            raise PermissionError("Read-only and Ask first computer access need Windows' Secondary Logon service, which is turned off on this "
                                  "computer, so the command did not run. Don't retry it; tell the user.") from error
        return False


def set_keepalive(stream):
    """Windows: enable TCP keepalives (15 s idle, 5 s probe) so post-sleep half-open SSE sockets reconnect fast."""
    if not WINDOWS:
        return
    sock = getattr(getattr(getattr(stream, 'fp', None), 'raw', None), '_sock', None)
    if sock is not None:
        with contextlib.suppress(OSError, AttributeError):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            sock.ioctl(socket.SIO_KEEPALIVE_VALS, (1, 15_000, 5_000))


# Git Bash find -exec and its xargs children need room for file names even with a large login environment (#6080).
# Keep Git's tools and the same /tmp mapping, including a read-only job's private temp folder.
WINDOWS_FIND = '/usr/bin/env -i PATH=/usr/bin LC_ALL=C.UTF-8 TMP="$TMP" TEMP="$TEMP" TMPDIR="$TMPDIR" /usr/bin/find'


def sweep_windows_copies():
    """Removes Core's copy staging (/tmp/cloudroom.*, /tmp/cloudroom-copy-*) over a day old: a `room-cli mac` copy whose
    CLI was stopped never asks for its cleanup, and Git Bash's /tmp is the user's temp folder, which Windows keeps (#958)."""
    with contextlib.suppress(OSError, subprocess.SubprocessError, TypeError):
        bash = git_bash()
        if not bash:
            return
        # Explicit /usr/bin paths: non-login bash.exe doesn't add /usr/bin to PATH, so bare `find` hits System32\find.exe.
        subprocess.run([bash, '-c', f"{WINDOWS_FIND} /tmp -maxdepth 1 -type d \\( -name 'cloudroom.*' -o -name 'cloudroom-copy-*' \\) -mmin +1440 "
                        "-exec /usr/bin/rm -rf {} +"], stdin=subprocess.DEVNULL, capture_output=True, timeout=300, creationflags=NO_WINDOW)


def windows_stop(job, terminate):
    """Ends every process in a Mac job's job object (terminate), and frees its handle."""
    import ctypes
    from ctypes import wintypes as w
    k = ctypes.WinDLL('kernel32', use_last_error=True)
    k.TerminateJobObject.argtypes, k.CloseHandle.argtypes = (w.HANDLE, w.UINT), (w.HANDLE,)
    if terminate:
        k.TerminateJobObject(job, 1)
    k.CloseHandle(job)


def private_json(path):
    fd = os.open(path, os.O_RDONLY | NOFOLLOW)
    with os.fdopen(fd) as file:
        info = os.fstat(file.fileno())
        if not WINDOWS and (info.st_uid != os.getuid() or info.st_mode & 0o077):
            raise ValueError('Preview configuration must be private and owned by this user')
        return json.load(file)


def save(path, value):
    temporary = path.with_suffix('.pending')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as file:
        json.dump(value, file); file.flush(); os.fsync(file.fileno())
    temporary.replace(path)


def exclusive(file):
    """Locks `file` for this process, or raises BlockingIOError while another process holds it."""
    if not WINDOWS:
        return fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    file.seek(0)
    try:
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        raise BlockingIOError('Locked by another process') from None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError('Preview control requests cannot redirect')


class ControlError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__('Preview control returned HTTP ' + str(code))


# HTTPS settings. urllib reads the macOS proxy setting only when these are built, so the helper rebuilds them while it
# can't connect: turning off a VPN or proxy then needs no restart (#109). Certificates come from the list shipped next to
# Cloudroom's Python (cacert.pem), else Python's own OpenSSL file, never the macOS Keychain.
NET = {}
NETWORK_SECONDS = 30
# Wakes job streams waiting to retry when the app asks to check again.
NUDGE = threading.Condition()
# Proxies such as Cloudflare refuse urllib's default User-Agent, so the helper names itself on every request.
USER_AGENT = 'Cloudroom-Helper'


def tls():
    bundled = os.path.join(sys.prefix, 'cacert.pem')
    context = ssl.create_default_context(cafile=bundled if os.path.isfile(bundled) and not os.environ.get('SSL_CERT_FILE') else None)
    # A self-hosted Core's private CA, added to the normal roots as the app's Node does (#3118). Like Node, an unreadable
    # or invalid file is skipped (ssl.SSLError is an OSError).
    extra = os.environ.get('NODE_EXTRA_CA_CERTS')
    if extra:
        try:
            context.load_verify_locations(cafile=extra)
        except OSError:
            pass
    return context


def extra_ca():
    """The background helper trusts the same extra CA as tls(). Absolute, as it runs from another folder (#3118)."""
    extra = os.environ.get('NODE_EXTRA_CA_CERTS')
    return {'NODE_EXTRA_CA_CERTS': os.path.abspath(extra)} if extra else {}


def network():
    context, proxies = tls(), urllib.request.getproxies()
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.ProxyHandler(proxies), urllib.request.HTTPSHandler(context=context))
    opener.addheaders = [('User-Agent', USER_AGENT)]
    NET.update(opener=opener, proxies=proxies, cas=context.cert_store_stats()['x509_ca'], at=time.monotonic())


network()


def control(url, body, method, headers, timeout=5):
    request = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None,
                                     method=method, headers={**headers, 'Content-Type': 'application/json'})
    deadline = time.monotonic() + timeout  # One deadline for the whole answer, as Rust's (#2059).
    try:
        with NET['opener'].open(request, timeout=timeout) as response:
            raw = b''
            while len(raw) <= 256 * 1024 and (left := deadline - time.monotonic()) > 0:
                # Read each time: Python 3.12+ closes the socket once the whole Content-Length is in.
                if sock := getattr(getattr(response.fp, 'raw', None), '_sock', None):
                    sock.settimeout(left)  # So a slow body ends at the deadline.
                if not (chunk := response.read1(65536)):
                    break
                raw += chunk
            if len(raw) > 256 * 1024:
                raise ValueError('Preview response is too large')
            if time.monotonic() >= deadline:
                raise TimeoutError('Preview control timed out')
            if response.length:  # Cut off before its Content-Length: a network failure, as in Rust.
                raise http.client.IncompleteRead(raw, response.length)
            try:
                return json.loads(raw)
            except RecursionError:
                raise ValueError('Preview response JSON is too deeply nested') from None
            except ValueError:
                if response.length is None and not response.chunked:  # No framing: maybe cut off, even in its headers.
                    raise http.client.IncompleteRead(raw) from None
                raise
    except urllib.error.HTTPError as error:
        error.close()
        raise ControlError(error.code) from None
    except http.client.HTTPException as error:  # A garbled or cut-off answer, such as from a proxy, is a network failure.
        raise urllib.error.URLError(error) from None


def website(config, connection):
    base = connection.get('websiteUrl', 'https://www.cloudroom.dev').rstrip('/')
    url = urllib.parse.urlsplit(base)
    if base not in ('https://www.cloudroom.dev', config.get('website')) and not (url.scheme == 'http' and url.hostname == '127.0.0.1' and url.port and not url.path and not url.query and not url.fragment and not url.username):
        raise ValueError('Invalid managed preview service')
    return base


class Core:
    """The paired VM's core, or, with `url` and `token`, one awake cloud sandbox's core."""
    def __init__(self, config, url=None, token=None, thread=None):
        connection = private_json(config['connectionFile'])
        self.config, self.connection = config, connection
        self.sandbox, self.thread = url is not None, thread
        self.url = (url or connection['url']).rstrip('/')
        parts = urllib.parse.urlsplit(self.url)
        if (parts.scheme != 'https' and not (parts.scheme == 'http' and parts.hostname in {'localhost', '127.0.0.1', '::1'})) or parts.username or parts.password or parts.query or parts.fragment:
            raise ValueError('Use an authenticated HTTPS core connection')
        if not self.sandbox and config['binding'] != [self.url, (connection.get('account') or {}).get('id')]:
            raise ValueError('Preview connection belongs to another account or VM')
        token = token if self.sandbox else connection.get('token', '')
        gate = None if self.sandbox else connection.get('gateToken')
        if not token or any(ord(c) < 33 or ord(c) > 126 for c in token):
            raise ValueError('Sign in to Cloudroom again')
        if gate is not None and (not gate or any(c not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._~-' for c in gate)):
            raise ValueError('Invalid hosting credential')
        # Some sandbox proxies replace Authorization with their own login, so Core also reads X-Cloudroom-Token.
        self.headers = {'Authorization': 'Bearer ' + token, 'X-Cloudroom-Token': token, **({'Cookie': '_port_auth=' + gate} if gate else {})}
        # A sandbox gets a new token on every wake, so its tunnels and streams are rebuilt.
        self.key = (self.url, token)

    def prepare(self):
        account = (self.connection.get('account') or {}).get('id')
        if not account:
            return
        uuid.UUID(account)
        credential = base64.b64encode((account + ':' + self.connection['token']).encode()).decode()
        return self.fetch(website(self.config, self.connection) + '/api/desktop/previews', {}, None, {'Authorization': 'Basic ' + credential})

    def request(self, path, body=None, method=None):
        return self.fetch(self.url + '/v1/previews' + path, body, method, self.headers)

    def fetch(self, url, body, method, headers, timeout=5):
        return control(url, body, method, headers, timeout)


AWAKE = {'at': 0.0, 'checked': 0.0, 'key': None, 'list': [], 'blocked': 0, 'every': 60.0, 'lock': threading.Lock(),
         'seen': 0.0, 'since': 0.0, 'told': 0.0, 'online': None,  # tell_back
         'push': None, 'live': False, 'slow': 0.0}  # listen: where to connect, whether it is, and the timer meanwhile
# Default poll when the server omits recheck_ms; clamped to [30s, 30m]. Idle helpers with Mac access off back off to 15m.
# The app touches `woke` after any wake, so new sandboxes still show up immediately.
AWAKE_SECONDS = 60
AWAKE_MIN_SECONDS = 30
AWAKE_MAX_SECONDS = 1800
AWAKE_IDLE_SECONDS = 900
# Why the helper last failed to list or reach sandboxes. A VPN, proxy, antivirus, or firewall can block this helper while
# the app still works, so status.json says why instead of "connected" (#109).
PROBLEMS, ISSUERS = {}, {}
# Show only problems that outlast the next minute's check: by then a sandbox that fell asleep has left the list,
# and a short network drop has passed. Never ask the website more often (db-load-budget).
PROBLEM_SECONDS = AWAKE_SECONDS + 15
HERE = 'this PC' if WINDOWS else 'this Mac'


def cause(error):
    """The error underneath: urllib wraps socket and TLS errors."""
    reason = getattr(error, 'reason', None)
    return reason if isinstance(reason, BaseException) else error


def unsent(error):
    """True only when the request surely never reached our servers: a refused certificate, no DNS answer, or a refused
    connection or proxy tunnel. A timeout or reset may have reached them, so it is not one of these."""
    reason = cause(error)
    return isinstance(reason, (ssl.SSLCertVerificationError, socket.gaierror, ConnectionRefusedError)) or str(reason).startswith('Tunnel connection failed')


def describe(step, error, url):
    """A failed step, twice: the reason Settings shows under its own title (only what the user can act on, never our
    servers or internals), and the detail the app saves with the account for debugging (#109, ADR 0201)."""
    code, reason = getattr(error, 'code', None), cause(error)
    detail = f"{step} ({'website' if step == 'list' else 'sandbox'}): {type(error).__name__}"
    detail += f' > {type(reason).__name__}' if reason is not error else ''
    if code:
        message = 'Sign out of Cloudroom and sign in again.' if code == 401 else "Cloudroom didn't answer as expected. This is usually temporary."
        detail += f' HTTP {code}'
    elif isinstance(reason, ssl.SSLCertVerificationError):
        message = f'A VPN, proxy, or antivirus on {HERE} may be intercepting secure connections.'
        detail += f' {reason.verify_code} {reason.verify_message}' + (f'; {issuer(url)}' if step == 'list' else '')
    elif isinstance(reason, socket.gaierror):
        message = f"{HERE[0].upper() + HERE[1:]} can't look up Cloudroom. Check the internet connection or VPN."
        detail += ' ' + str(reason)[:100]
    elif unsent(error):
        message = f'A firewall, VPN, or proxy on {HERE} may be blocking Cloudroom.'
        detail += ' ' + str(reason)[:100]
    elif isinstance(reason, (OSError, http.client.HTTPException)):  # A drop, timeout, or garbled answer may be our side too.
        message = f"The connection to Cloudroom keeps failing. It may be {HERE}'s network, or a temporary problem."
        detail += ' ' + str(reason)[:100]
    else:
        message = "Cloudroom didn't answer as expected. This is usually temporary."
        detail += ' ' + str(reason)[:100]
    route = 'route unknown'
    with contextlib.suppress(OSError, ValueError):
        # urllib follows macOS's system proxy; the app's Node code does not, so a proxy can break only this helper.
        host = urllib.parse.urlsplit(url).hostname
        route = 'via system proxy' if NET['proxies'].get('https') and not urllib.request.proxy_bypass(host) else 'direct'
    return message, f"{detail[:220]}; {route}; Python {sys.version.split()[0]}, {ssl.OPENSSL_VERSION}, {NET['cas']} CAs"


def issuer(url):
    """Who signed the website's certificate as this Mac gets it directly, such as an antivirus's own root. Once per run."""
    parts = urllib.parse.urlsplit(url)
    key = (parts.hostname, parts.port or 443)
    if key not in ISSUERS:
        ISSUERS[key] = 'issuer unknown'
        with contextlib.suppress(OSError, ValueError, subprocess.SubprocessError):
            context = ssl.create_default_context()
            context.check_hostname, context.verify_mode = False, ssl.CERT_NONE  # Only to read who signed it, never to send data.
            with socket.create_connection(key, timeout=3) as raw, context.wrap_socket(raw, server_hostname=key[0]) as tls:
                der = tls.getpeercert(binary_form=True)
            out = subprocess.run(['openssl', 'x509', '-inform', 'DER', '-noout', '-issuer'],
                                 input=der, capture_output=True, timeout=3, creationflags=NO_WINDOW).stdout
            ISSUERS[key] = 'direct ' + out.decode(errors='replace').strip()[:90] if out.strip() else 'issuer unknown'
    return ISSUERS[key]


def tell_back(config, url, headers):
    """Each pass while the last check worked, however rare checks are: tells the website once this computer has been awake
    and online for a minute, so Cloud threads waiting for it continue (ADR 20261217-233500). A sleeping laptop wakes only
    for seconds. Again each hour, in case one was missed."""
    now = time.time()
    gap, AWAKE['seen'] = now - AWAKE['seen'], now
    if not 0 <= gap < 45:  # It slept, was offline or just started.
        AWAKE.update(since=now, told=0.0)
    elif now - AWAKE['since'] >= AWAKE_SECONDS and now - AWAKE['told'] >= 3600 and not dark_wake():
        AWAKE['told'] = now - 3600 + AWAKE_SECONDS  # One that fails is sent again in a minute.
        with contextlib.suppress(OSError, ValueError):
            control(url, {'action': 'back', 'device': config['device']}, 'POST', headers)
            AWAKE['told'] = now


def recheck_seconds(answer):
    recheck = answer.get('recheck_ms')
    valid = isinstance(recheck, (int, float)) and not isinstance(recheck, bool) and recheck > 0
    return max(AWAKE_MIN_SECONDS, min(AWAKE_MAX_SECONDS, recheck / 1000.0)) if valid else AWAKE_SECONDS


HEARTBEAT, QUIET_SECONDS = b'\x81\x86\0\0\0\0bbt:hb', 30  # tunnel-contract's heartbeat, as a WebSocket frame.


def listen(folder):
    """Keeps one quiet connection to our relay, so this computer hears at once that a sandbox woke or needs it: `check` touches
    `woke`, as the app does. While it is down, checks keep their usual timer.
    Only while the app's `relay` file is there: Remote access off means no relay connection at all."""
    delay, allowed = 5, folder / 'relay'
    while True:
        time.sleep(random.uniform(0, delay))
        url, key = AWAKE['push'], AWAKE['key']
        if not url or not allowed.exists():
            continue
        delay = min(delay * 2, 600)
        try:
            status, remote, *_ = upgrade(url, {'Authorization': 'Basic ' + base64.b64encode(':'.join(key).encode()).decode(),
                                              'Sec-WebSocket-Version': 13, 'Sec-WebSocket-Key': base64.b64encode(os.urandom(16)).decode()})
            with remote:
                remote.settimeout(QUIET_SECONDS)
                data, heard, AWAKE['live'] = b'check', True, status == b'101'
                while data and AWAKE['live'] and AWAKE['key'] == key and allowed.exists():
                    delay = 120  # After a relay deploy, helpers come back spread over two minutes.
                    if b'check' in data:
                        (folder / 'woke').touch()
                    try:
                        data, heard = remote.recv(4096), True
                    except socket.timeout:  # The relay answers a heartbeat, a dead connection doesn't. (No TimeoutError before Python 3.10.)
                        AWAKE['live'], data, heard = heard, b'quiet', False
                        remote.sendall(HEARTBEAT)
        except (OSError, ValueError):
            pass
        finally:
            AWAKE['live'] = False


def cores(config):
    """The paired VM's core, if any, then every awake cloud sandbox's core (docs/scopes/sandboxes.md)."""
    connection = private_json(config['connectionFile'])
    # Another account signed in while this setup still runs (its stop failed): this device never pairs with its cores (#109).
    if (connection.get('account') or {}).get('id') != config['binding'][1]:
        return []
    found = [Core(config)] if connection.get('url') else []
    account, token = (connection.get('account') or {}).get('id'), connection.get('sandboxToken')
    if not account or not token:
        PROBLEMS.pop('sandboxes', None)
        return found
    woke = Path(config['connectionFile']).parent / 'cloudroom-preview' / 'woke'
    with AWAKE['lock']:
        nudged = False
        with contextlib.suppress(OSError):
            nudged = woke.stat().st_mtime > AWAKE['checked']
        every = max(AWAKE['every'], AWAKE['slow']) if AWAKE['live'] else AWAKE['every']
        due = AWAKE['key'] != (account, token) or nudged or time.monotonic() - AWAKE['at'] >= every
        # While something fails, reread the proxy setting every 30 s and before each new list.
        if PROBLEMS and (due or time.monotonic() - NET['at'] >= NETWORK_SECONDS):
            network()
        if due:
            AWAKE.update(at=time.monotonic(), checked=time.time(), key=(account, token), every=AWAKE_SECONDS, slow=0.0, online=None)
            try:
                uuid.UUID(account)
                credential = base64.b64encode((account + ':' + token).encode()).decode()
                url, headers = website(config, connection) + '/api/desktop/', {'Authorization': 'Basic ' + credential}
                listed = control(url + 'sandboxes', {'action': 'awake'}, 'POST', headers)
                parsed = []
                for entry in listed['sandboxes']:
                    origin, secret, thread = entry['origin'], entry['token'], entry.get('thread')
                    if not isinstance(origin, str) or not isinstance(secret, str) or not (thread is None or isinstance(thread, str)):
                        raise ValueError('Invalid sandbox list entry')
                    parsed.append((origin, secret, thread))
                every, push = recheck_seconds(listed), listed.get('push')
                if not parsed and (saved_level(config) or mac_level(config)) == 'off':
                    every = max(every, AWAKE_IDLE_SECONDS)
                push = push if isinstance(push, dict) and str(push.get('url')).startswith(('https://', 'http://127.0.0.1:')) else None
                AWAKE.update(list=parsed, every=every, blocked=0, online=(url + 'automations', headers), push=push and push['url'], slow=recheck_seconds(push or {}))
                PROBLEMS.pop('sandboxes', None)
            except (OSError, ValueError, KeyError, TypeError) as error:
                # Keep the last list. A request that never reached our servers is retried in 10-20 s, at random so Macs
                # never line up after an outage; that costs our servers nothing (db-load-budget). Others wait a minute.
                AWAKE['blocked'] = AWAKE['blocked'] + 1 if unsent(error) else 0
                if AWAKE['blocked']:
                    AWAKE['at'] = time.monotonic() - AWAKE_SECONDS + random.uniform(10, 20)
                # Under the lock, so a status written meanwhile never misses it. A certificate failure first probes the
                # website, once per run.
                PROBLEMS['sandboxes'] = describe('list', error, connection.get('websiteUrl') or 'https://www.cloudroom.dev')
        if AWAKE['online']:
            tell_back(config, *AWAKE['online'])
        awake = list(AWAKE['list'])
    if nudged:
        with NUDGE:
            NUDGE.notify_all()
    if config.get('ownThreads'):
        awake = own_threads(config, awake)
    for origin, secret, thread in awake:
        with contextlib.suppress(ValueError):
            found.append(Core(config, origin, secret, thread))
    return found


RELEASED = set()


def own_threads(config, awake):
    """Cloudroom Dev shares the real app's account, and a sandbox pairs only its first Mac helper. So Dev keeps the
    sandboxes of threads it woke (the app lists them in `own-threads`) and unpairs once from every other one."""
    owned = set()
    with contextlib.suppress(OSError):
        owned = set((Path(config['connectionFile']).parent / 'cloudroom-preview' / 'own-threads').read_text().split())
    for origin, secret, thread in awake:
        if thread not in owned and secret not in RELEASED:
            RELEASED.add(secret)
            with contextlib.suppress(OSError, ValueError):
                Core(config, origin, secret).request('/device/' + config['device'], method='DELETE')
    return [entry for entry in awake if entry[2] in owned]


class Upstream(http.client.HTTPConnection):
    def __init__(self, path, attempt=None):
        super().__init__('localhost', timeout=10)
        self.path, self.attempt = path, attempt  # The readiness probe's own record goes around the listener (#3896).

    def connect(self):
        if WINDOWS or self.attempt:
            relay = RELAYS.get(self.path)
            if relay is None:
                raise ConnectionRefusedError('Preview tunnel closed')
            self.sock = relay.client(self.attempt)
            self.sock.settimeout(self.timeout)
        else:
            self.sock = socket.socket(socket.AF_UNIX)
            self.sock.settimeout(self.timeout)
            self.sock.connect(str(self.path))
        self.transport = self.sock


class UpgradeResponse(http.client.HTTPResponse):
    def __init__(self, sock, *args, **kwargs):
        super().__init__(sock, *args, **kwargs)
        self.fp.close()
        # Do not consume WebSocket frames while parsing the HTTP upgrade headers.
        self.fp = sock.makefile('rb', buffering=0)


HOP = {'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'}


class Proxy(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    rbufsize = 0

    def log_message(self, *_):
        pass

    def setup(self):
        super().setup()
        # A browser connection keeps its tunnel for its next requests: a new tunnel per request cost every dev module its
        # own HTTPS upgrade (#2428).
        self.upstream = None
        with self.server.tunnel.connections_lock:
            self.server.tunnel.connections.add(self.connection)

    def finish(self):
        if self.upstream:
            self.upstream.close()
        with self.server.tunnel.connections_lock:
            self.server.tunnel.connections.discard(self.connection)
        super().finish()

    def handle_one_request(self):
        try:
            # 15 s for the browser's next request. A kept tunnel the app closed meanwhile ends this connection too, so the
            # browser's next request opens a new one.
            kept = self.upstream and self.upstream.sock
            if kept and self.connection not in select.select([self.connection, kept], [], [], 15)[0]:
                self.close_connection = True
                return
            super().handle_one_request()
        except (OSError, ValueError, http.client.HTTPException):
            self.close_connection = True

    def forward(self):
        keep, self.close_connection = not self.close_connection, True
        expected = self.server.authority
        origin = self.headers.get('Origin')
        if self.headers.get_all('Host') != [expected] or origin is not None and origin != 'http://' + expected:
            # A plain loopback visit, like a Windows browser expecting an app in WSL on the same port, learns why (#1879).
            port = self.server.server_port
            hint = None
            if origin is None and self.headers.get_all('Host') in ([f'localhost:{port}'], [f'127.0.0.1:{port}'], [f'[::1]:{port}']):
                hint = f"Cloudroom's preview helper uses this port. Open http://{expected}/ for the preview, or run your own app on another port"
            self.send_error(403, 'Preview origin is not allowed', hint); return
        if self.headers.get('Sec-Fetch-Site') == 'cross-site' and not (self.command in {'GET', 'HEAD'} and self.headers.get('Sec-Fetch-Mode') == 'navigate' and self.headers.get('Sec-Fetch-Dest') == 'document'):
            self.send_error(403, 'Cross-site preview request blocked'); return
        if not self.path.startswith('/') or self.path.startswith('//') or len(self.headers.get_all('Content-Length', [])) > 1:
            self.send_error(400, 'Invalid preview request'); return
        if self.headers.get('Transfer-Encoding'):
            self.send_error(411, 'Use a content length for preview uploads'); return
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            self.send_error(400, 'Invalid content length'); return
        if length < 0:
            self.send_error(400, 'Invalid content length'); return
        websocket = self.headers.get('Upgrade', '').lower() == 'websocket'
        if websocket and origin != 'http://' + expected:
            self.send_error(403, 'WebSocket origin is required'); return
        connection_headers = {v.strip().lower() for v in self.headers.get('Connection', '').split(',')}
        probe = self.server.tunnel.probe  # Only the readiness probe's own connection fills its record (#3896).
        attempt = probe[1] if probe and probe[0] == self.client_address else None
        upstream, self.upstream = self.upstream or Upstream(self.server.tunnel.socket_path, attempt), None
        reused = upstream.sock is not None
        if reused:
            upstream.sock.settimeout(upstream.timeout)
        if websocket:
            upstream.response_class = UpgradeResponse
        response = None
        sent_headers = False
        try:
            upstream.putrequest(self.command, self.path, skip_host=True, skip_accept_encoding=True)
            for key, value in self.headers.items():
                if key.lower() not in HOP | connection_headers:
                    upstream.putheader(key, value)
            if websocket:
                upstream.putheader('Connection', 'Upgrade'); upstream.putheader('Upgrade', 'websocket')
            upstream.endheaders()
            while length:
                data = self.rfile.read(min(length, 64 * 1024))
                if not data:
                    return
                upstream.send(data); length -= len(data)
            response = upstream.getresponse()
            upstream.transport.settimeout(None)
            self.send_response_only(response.status)
            excluded = HOP | {v.strip().lower() for v in response.getheader('Connection', '').split(',')}
            for key, value in response.getheaders():
                if key.lower() not in excluded | {'x-cloudroom-preview'}:
                    self.send_header(key, value)
            self.send_header('X-Cloudroom-Preview', self.server.tunnel.generation)
            self.send_header('Content-Security-Policy', "frame-ancestors 'self'")
            # A body whose end is known (a length, chunks, or none) lets the browser send its next request here.
            chunks = response.chunked and response.length is None
            keep = keep and response.status != 101 and (chunks or response.length is not None)
            if chunks:
                self.send_header('Transfer-Encoding', 'chunked')
            self.send_header('Connection', 'Upgrade' if response.status == 101 else 'keep-alive' if keep else 'close')
            if response.status == 101:
                self.send_header('Upgrade', 'websocket')
            self.end_headers()
            sent_headers = True
            if response.status == 101:
                if not websocket or upstream.sock is None:
                    return
                self.connection.settimeout(30); upstream.sock.settimeout(30)
                while not self.server.tunnel.closed:
                    readable, _, _ = select.select([self.connection, upstream.sock], [], [], 1)
                    for source in readable:
                        data = source.recv(64 * 1024)
                        if not data:
                            return
                        (upstream.sock if source is self.connection else self.connection).sendall(data)
            else:
                while data := response.read1(64 * 1024):
                    self.wfile.write(b'%x\r\n%s\r\n' % (len(data), data) if chunks else data); self.wfile.flush()
                if chunks:
                    self.wfile.write(b'0\r\n\r\n'); self.wfile.flush()
                keep = keep and not response.length  # A length left means the app ended early.
                if keep and self.server.tunnel.reuse:
                    self.upstream = upstream
                self.close_connection = not keep
        except (OSError, ValueError, http.client.HTTPException) as error:
            self.close_connection = True
            # A kept tunnel the app just closed: the browser retries on a new connection, as after any keep-alive close.
            if not sent_headers and not self.wfile.closed and not (reused and isinstance(error, ConnectionError)):
                with contextlib.suppress(OSError):
                    if getattr(self.server.tunnel.process, 'down', False):
                        self.send_error(502, "Your app's server in the sandbox isn't running. A sleep stops every server: ask the agent to start it again")
                    else:
                        self.send_error(502, 'Cloud preview unavailable; reconnecting')
        finally:
            if response is not None:
                response.close()
            if upstream is not self.upstream:
                upstream.close()

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = forward


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    # Windows lets a second program bind a port in use: always with SO_REUSEADDR, and on 127.0.0.1 over another program's
    # 0.0.0.0 or :: listener; macOS too, with SO_REUSEADDR. That would take over the user's own local server, so a port
    # that answers counts as taken.
    allow_reuse_address = not WINDOWS

    def server_bind(self):
        port = self.server_address[1]
        with socket.socket(self.address_family) as probe:
            probe.settimeout(.5)
            if port and probe.connect_ex(self.server_address) == 0:
                raise OSError(f'Port {port} is in use by another program')
        if WINDOWS:
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def get_request(self):
        connection, address = super().get_request()
        connection.settimeout(15)
        # A head and its body go out as separate writes: Nagle would hold the body for the browser's ACK.
        connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        return connection, address


class Server6(Server):
    address_family = socket.AF_INET6


# Windows' Python has no Unix sockets, so there each relay is found by its tunnel's socket path and hands out socket pairs.
# Elsewhere only the readiness probe takes one (#3896).
RELAYS = {}


def reachable(path):
    """The tunnel's local end is there: its Unix socket, or on Windows its relay."""
    return path in RELAYS if WINDOWS else path.exists()


def upgrade(url, headers, protocol='websocket'):
    """Asks `url` to switch protocols: the answer's status, the open socket, any bytes already read past the headers, and
    the answer's head."""
    url = urllib.parse.urlsplit(url)
    remote = socket.create_connection((url.hostname, url.port or (443 if url.scheme == 'https' else 80)), timeout=10)
    if url.scheme == 'https':
        remote = tls().wrap_socket(remote, server_hostname=url.hostname)
    headers = ''.join(f'{key}: {value}\r\n' for key, value in {'User-Agent': USER_AGENT, **headers}.items())
    remote.sendall(f'GET {url.path}?{url.query} HTTP/1.1\r\nHost: {url.netloc}\r\nConnection: Upgrade\r\nUpgrade: {protocol}\r\n{headers}\r\n'.encode())
    head = b''
    while b'\r\n\r\n' not in head:
        chunk = remote.recv(4096)
        if not chunk or len(head) > 16384:
            raise OSError('Preview tunnel closed')
        head += chunk
    head, rest = head.split(b'\r\n\r\n', 1)
    return b''.join(head.split(b'\r\n', 1)[0].split()[1:2]), remote, rest, head


def frame(opcode, data):
    """One WebSocket frame from this helper, masked as RFC 6455 asks of every client."""
    size, mask = len(data), os.urandom(4)
    length = bytes([0x80 | size]) if size < 126 else b'\xfe' + size.to_bytes(2, 'big') if size < 65536 else b'\xff' + size.to_bytes(8, 'big')
    masked = (int.from_bytes(data, 'big') ^ int.from_bytes((mask * (size // 4 + 1))[:size], 'big')).to_bytes(size, 'big')
    return bytes([0x80 | opcode]) + length + mask + masked


class Attempt:
    """One tunnel attempt (#3896): whether an answer came back and where it stopped. Nothing back: turned away, as by the
    relay in front of a VPS (#1798), failed, or no app answer yet, as through a stalled sandbox (#2016). Core's 409 is an
    answer: nothing listens on the port. Only the readiness probe's own attempt reaches the status, never a browser's."""
    answered, stage = False, None


class Relay:
    """Sandbox previews (no SSH): each local connection becomes an HTTPS upgrade to the sandbox core, which
    joins it to the agent's port. It mimics the SSH process interface the tunnel code expects."""
    def __init__(self, core, port, device, path):
        self.core, self.port, self.device, self.stopped = core, port, device, False
        self.down = False  # Core found nothing listening on the port, as after a sleep.
        self.names = ('websocket', 'frames', 'cloudroom-tunnel')  # What to ask for, the one that opened last first.
        self.stderr = io.BytesIO()
        self.path, self.listener = path, None
        if not WINDOWS:
            self.listener = socket.socket(socket.AF_UNIX)
            try:
                self.listener.bind(str(path)); os.chmod(path, 0o600); self.listener.listen(32)
                self.serving = threading.Thread(target=self.serve, daemon=True)
                self.serving.start()
            except BaseException:
                self.listener.close()  # A path too long for a Unix socket, say: nothing stays open.
                raise
        RELAYS[path] = self  # Only once its setup worked.

    def listening(self):
        """Browsers' connections still get in: on Windows through client(), elsewhere through the listener, which the
        readiness probe goes around (#3896)."""
        return WINDOWS or self.listener.fileno() != -1 and self.serving.is_alive()

    def serve(self):
        while not self.stopped:
            try:
                client, _ = self.listener.accept()
            except OSError:
                # A client that left first or a full file table passes; ending here left the tunnel looking alive but
                # dead until the preview was reopened (#902). Only terminate() stops it.
                time.sleep(.1)
                continue
            threading.Thread(target=self.pipe, args=(client,), daemon=True).start()

    def client(self, attempt=None):
        local, relayed = socket.socketpair()
        threading.Thread(target=self.pipe, args=(relayed, attempt), daemon=True).start()
        return local

    def open(self, attempt):
        self.down = False  # Only this attempt's answer counts, never an older one's.
        # Some sandbox proxies relay bytes only after a WebSocket handshake; cores before 0.1.35 know only cloudroom-tunnel.
        # The relay in front of a user's VPS carries only real WebSocket messages and refuses both (#1798): `frames` makes a
        # real handshake, and a Core that answers it sends the same bytes in WebSocket frames. A 400 tries the next name.
        names = self.names
        for name in names:
            try:
                opened = self.connect(name, attempt)
            except PermissionError:
                if name == names[-1]:
                    raise
                continue
            self.names = (name, *(other for other in names if other != name))
            return opened

    def connect(self, name, attempt):
        key = base64.b64encode(os.urandom(16)).decode() if name == 'frames' else None
        handshake = {'Sec-WebSocket-Version': 13, 'Sec-WebSocket-Key': key} if key else {}
        attempt.stage = 'the tunnel request got no answer within 10 s'
        try:
            status, remote, rest, head = upgrade(f'{self.core.url}/v1/previews/{self.port}/tunnel?device={self.device}',
                                                 {**self.core.headers, **handshake}, 'websocket' if key else name)
        except OSError as error:
            if not isinstance(error, TimeoutError):
                attempt.stage = 'the tunnel request failed before any answer'
            raise
        attempt.answered = status == b'409'
        attempt.stage = f'the tunnel request got HTTP {status.decode()}' if status.isdigit() and len(status) == 3 else 'the tunnel request got no HTTP answer'
        if status == b'400':
            remote.close()
            raise PermissionError('Preview tunnel protocol refused')
        self.down = status == b'409'
        if status != b'101':
            raise OSError('Preview tunnel refused')
        # A Core that knows frames answers the handshake; an older one opens the raw tunnel without a word.
        accept = next((line.split(b':', 1)[1].strip() for line in head.split(b'\r\n')[1:] if line.lower().startswith(b'sec-websocket-accept:')), None)
        if key and accept not in (None, base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest())):
            remote.close()
            attempt.stage = 'the tunnel request got a wrong WebSocket answer'
            raise OSError(attempt.stage)
        attempt.stage = 'the tunnel opened, but nothing came back within 10 s'
        remote.settimeout(None)
        return remote, rest, bool(key and accept)

    def pipe(self, client, attempt=None):
        attempt = attempt or Attempt()
        try:
            remote, rest, framed = self.open(attempt)
        except OSError:
            client.close(); return
        if framed:
            return self.frames(client, remote, rest, attempt)
        def copy(source, target):
            with contextlib.suppress(OSError):
                while data := source.recv(65536):
                    if source is remote:
                        attempt.answered = True  # The app's answer came back through the tunnel.
                    target.sendall(data)
            if source is remote and not attempt.answered:
                attempt.stage = 'the tunnel closed before the app answered'
            with contextlib.suppress(OSError):
                target.shutdown(socket.SHUT_WR)
        with contextlib.suppress(OSError):
            if rest:
                client.sendall(rest)
        back = threading.Thread(target=copy, args=(remote, client), daemon=True)
        back.start(); copy(client, remote); back.join()
        client.close(); remote.close()

    def frames(self, client, remote, rest, attempt):
        """`pipe` behind a relay that carries only WebSocket messages (#1798): the same bytes, in binary frames. Core
        sends at most 64 KiB a message; a bigger or masked one is a broken relay and ends the tunnel. Nothing on this path
        pings, so pings get no answer. Either side's close ends both: the relay passes no half-close on."""
        def back():
            buffer, closed = bytearray(rest), 'the tunnel closed before the app answered'
            def take(size):
                while len(buffer) < size:
                    if not (data := remote.recv(65536)):
                        raise OSError('Preview tunnel closed')
                    buffer.extend(data)
                taken = bytes(buffer[:size]); del buffer[:size]
                return taken
            with contextlib.suppress(OSError):
                while True:
                    first, second = take(2)
                    size = int.from_bytes(take({126: 2, 127: 8}[second & 127]), 'big') if second & 127 > 125 else second & 127
                    if second & 128 or size > 1 << 20:
                        break
                    data, opcode = take(size), first & 15
                    if opcode == 8:
                        code = int.from_bytes(data[:2], 'big')
                        if 4100 <= code < 4600:  # Core's refusal: 4000 + the HTTP status, 4409 when nothing listens.
                            attempt.answered, self.down, closed = code == 4409, code == 4409, f'the tunnel request got HTTP {code - 4000}'
                        break
                    if opcode < 3 and data:
                        attempt.answered = True  # The app's answer came back through the tunnel.
                        client.sendall(data)
            if not attempt.answered:
                attempt.stage = closed
            with contextlib.suppress(OSError):
                client.shutdown(socket.SHUT_WR)
        thread = threading.Thread(target=back, daemon=True)
        thread.start()
        with contextlib.suppress(OSError):
            while data := client.recv(65536):
                remote.sendall(frame(2, data))
            remote.sendall(frame(8, (1000).to_bytes(2, 'big')))
        with contextlib.suppress(OSError):
            remote.shutdown(socket.SHUT_RDWR)  # Ends `back` too.
        thread.join(); client.close(); remote.close()

    def poll(self):
        return 0 if self.stopped else None

    def terminate(self):
        self.stopped = True
        RELAYS.pop(self.path, None)
        with contextlib.suppress(OSError, AttributeError):
            self.listener.close()
    kill = terminate

    def wait(self, timeout=None):
        return 0


class Tunnel:
    def __init__(self, folder, core, port, generation, device, metadata, allow_private, local_port):
        self.closed, self.probe = False, None
        self.connections = set()
        self.connections_lock = threading.Lock()
        self.endpoint, self.core = metadata, core
        self.port, self.generation = port, generation
        self.relay = bool(metadata.get('tunnel'))
        # A tunnel may carry a browser connection's next requests: SSH, or a Core that counts page loads on every read.
        self.reuse = not self.relay or metadata.get('reuse') is True
        suffix = hashlib.sha256(core.url.encode()).hexdigest()[:8] if core.sandbox else ''
        self.socket_path = folder / f'p{port}{suffix}.sock'
        self.socket_path.unlink(missing_ok=True)
        self.log_path = folder / f'ssh-{port}{suffix}.log'
        self.stderr = bytearray()
        if self.relay:
            self.process = Relay(core, port, device, self.socket_path)
        else:
            self.process = self.ssh(folder, port, metadata, allow_private)
        self.listen(port, device, local_port)

    def ssh(self, folder, port, metadata, allow_private):
        if WINDOWS:
            raise OSError('SSH previews (VMs) need macOS or Linux')
        address = ipaddress.ip_address(metadata['host'])
        if not address.is_global and not allow_private:
            raise ValueError('Private SSH addresses require explicit self-hosted setup')
        if metadata.get('user') != 'cloudroom-preview' or type(metadata.get('port')) is not int or not 1 <= metadata['port'] <= 65535:
            raise ValueError('Invalid preview SSH endpoint')
        key = metadata.get('host_key', '')
        if len(key) != 80 or not key.startswith('ssh-ed25519 ') or any(c not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=' for c in key[12:]):
            raise ValueError('Invalid SSH host identity')
        known = folder / 'known_hosts'
        known.write_text('cloudroom-preview ' + key + '\n'); known.chmod(0o600)
        command = ['/usr/bin/ssh', '-F', '/dev/null', '-N', '-T', '-i', str(folder / 'id_ed25519'),
                   '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                   '-o', 'HostKeyAlias=cloudroom-preview', '-o', 'UserKnownHostsFile=' + str(known),
                   '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=5',
                   '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
                   '-L', f'{self.socket_path}:127.0.0.1:{port}', '-p', str(metadata['port']), f'cloudroom-preview@{address}']
        return subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

    def listen(self, port, device, local_port):
        def capture():
            while data := self.process.stderr.read(1024):
                self.stderr.extend(data)
                del self.stderr[:-16384]
        self.capture = threading.Thread(target=capture, daemon=True)
        self.capture.start()
        try:
            # Browsers try ::1 first for *.localhost, so hold the port on both loopbacks. Otherwise another app on
            # [::1]:port answers the browser while the IPv4 health check still passes (#837).
            for attempt in (local_port, 0, 0, 0):
                try:
                    self.server = Server(('127.0.0.1', attempt), Proxy)
                except OSError:
                    continue
                try:
                    self.servers = [self.server, Server6(('::1', self.server.server_port), Proxy)]
                    break
                except OSError as error:
                    if error.errno in (errno.EADDRNOTAVAIL, errno.EAFNOSUPPORT, errno.EPROTONOSUPPORT):  # No IPv6 loopback, so browsers use IPv4.
                        self.servers = [self.server]
                        break
                    self.server.server_close()
            else:
                raise OSError('No free local preview port')
            for server in self.servers:
                server.authority = f'p{port}-{device[:8]}.localhost:{self.server.server_port}'
                server.tunnel = self
                threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .1}, daemon=True).start()
        except BaseException:
            self.process.terminate(); self.process.wait(timeout=6)
            self.capture.join(timeout=1); self.process.stderr.close()
            raise

    def healthy(self):
        """Whether the browser-facing proxy answers on every loopback for this generation, and what the probe's own tunnel
        attempt got (#3896): None once an answer came back, else where it stopped ('' if nowhere yet)."""
        attempt, ready = Attempt(), False
        if self.process.poll() is None and reachable(self.socket_path) and (not self.relay or self.process.listening()):
            with contextlib.suppress(OSError, http.client.HTTPException):
                for server in self.servers:  # Each loopback the browser may use.
                    attempt = Attempt()
                    connection = http.client.HTTPConnection(server.server_address[0], self.server.server_port, timeout=10)
                    try:
                        connection.connect()
                        if self.relay:
                            self.probe = connection.sock.getsockname(), attempt
                        connection.request('HEAD', '/', headers={'Host': self.server.authority})
                        if connection.getresponse().getheader('X-Cloudroom-Preview') != self.generation:
                            break
                    finally:
                        self.probe = None  # Before the connection closes, so a later one on its port never matches.
                        connection.close()
                else:
                    ready = True
        return ready, None if ready or attempt.answered else attempt.stage or ''

    def close(self):
        self.closed = True
        for server in self.servers:
            server.shutdown(); server.server_close()
        with self.connections_lock:
            for connection in self.connections:
                with contextlib.suppress(OSError):
                    connection.shutdown(socket.SHUT_RDWR)
        self.process.terminate()
        try:
            self.process.wait(timeout=6)
        except subprocess.TimeoutExpired:
            self.process.kill(); self.process.wait()
        self.capture.join(timeout=1); self.process.stderr.close()
        self.log_path.write_bytes(self.stderr); self.log_path.chmod(0o600)
        self.socket_path.unlink(missing_ok=True)


def identity(folder):
    key = folder / 'id_ed25519'
    public = folder / 'id_ed25519.pub'
    if not key.exists() and not public.exists():
        # Windows 10 and 11 include OpenSSH's ssh-keygen on PATH.
        try:
            subprocess.run(['ssh-keygen' if WINDOWS else '/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(key)],
                           check=True, capture_output=True, creationflags=NO_WINDOW)
        except FileNotFoundError:
            if not WINDOWS:
                raise
            # Windows' "[WinError 2]" names no program (#3281). ASCII only: stderr may use a legacy code page.
            raise OSError("ssh-keygen wasn't found. Add Windows' OpenSSH Client in Settings, System, Optional features, then restart Cloudroom") from None
    info = key.lstat()
    if key.is_symlink() or not WINDOWS and (info.st_uid != os.getuid() or info.st_mode & 0o077) or public.is_symlink():
        raise ValueError('Unsafe preview SSH key')
    return ' '.join(public.read_text().split()[:2])


MAC_LIMIT = 16 * 1024 * 1024
MAC_LEVELS = ('off', 'read-only', 'ask', 'full')
# Read-only commands (ADR 0186): no file writes outside their own temp folder (TEMP, their TMPDIR) and copy staging
# (/tmp/cloudroom.*, a pull's /tmp/cloudroom-copy-*), so they can't take over other programs' temp files or sockets, like
# tmux's (#1933). Apple's bash 3.2 ignores TMPDIR for here-documents, so it may also create and remove its own
# /tmp/sh-thd-N, but never write into one that exists. They can listen on Unix sockets only in their own temp folder.
# No signals to other processes, and no tools that drive apps, system settings or the Keychain. Beyond those, they cannot
# run programs from the temp folders, open apps or URLs through Launch Services, send Apple Events, create launchd
# jobs, write preferences through cfprefsd, or talk to Keychain daemons (trustd stays open for HTTPS).
# Nothing they start outlives them (end). macOS also refuses setuid tools like ps and top here; pgrep and lsof still work.
# They also cannot reach this Mac's own servers and sockets (the app's local API, ssh-agent, Docker; DNS still works) or
# read Cloudroom's folders beyond its tools (hidden_folders), so they cannot act through the app, its tokens or its
# browser's logins (ADR 0260), nor the user's own keys (USER_KEYS). The internet works.
READ_ONLY = ('(version 1)(allow default)(deny file-write*)'
             '(allow file-write* (subpath (param "TEMP")) (regex #"^/private/tmp/cloudroom\\.") (regex #"^/private/tmp/cloudroom-copy-")'
             ' (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))'
             # bash 3.2 creates a here-document, reopens it by name, then unlinks it (redir.c). A new file needs
             # only file-write-create; file-write-data would let a command write into another program's mid-read.
             # bash picks the folder with access(W_OK): /var/tmp/, /tmp, /var/tmp, /usr/tmp, then the current one
             # (tmpfile.c). Seatbelt answers that with file-write-data on the folder itself, so only /tmp gets it. That
             # creates, renames or removes nothing there: those check the entry's own path (file-write-create,
             # file-write-unlink), denied but for sh-thd-N, and a folder can't be opened for writing or truncated.
             '(allow file-write-create file-write-unlink (regex #"^/private/tmp/sh-thd-[0-9]+$"))'
             '(allow file-write-data (literal "/private/tmp"))'
             '(deny signal (target others))(deny mach-priv-task-port (target others))(deny file-mount)'
             '(deny process-exec (literal "/usr/bin/osascript") (literal "/usr/bin/open") (literal "/usr/bin/shortcuts")'
             ' (literal "/usr/bin/automator") (literal "/bin/launchctl") (literal "/usr/bin/tccutil") (literal "/usr/bin/defaults")'
             ' (literal "/usr/bin/security") (regex #"/git-credential-osxkeychain$")'
             ' (regex #"/docker-credential-osxkeychain$") (regex #"/docker-credential-desktop$"))'
             '(deny process-exec (subpath "/private/tmp") (subpath "/private/var/folders"))'
             # System services act outside this sandbox, so block the routes rather than only the tools that use them.
             # Keep com.apple.trustd and com.apple.trustd.agent open so HTTPS/TLS verification still works.
             '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents")'
             ' (global-name "com.apple.lsd.open") (global-name "com.apple.lsd.openurl") (global-name "com.apple.lsd.modifydb")'
             ' (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.securityd.general")'
             ' (global-name "com.apple.securityd.sos") (global-name "com.apple.securityd.ckks") (global-name "com.apple.securityd.systemkeychain")'
             ' (global-name "com.apple.secd") (global-name "com.apple.security.octagon") (global-name "com.apple.security.kcsharing")'
             ' (global-name "com.apple.security.agent") (global-name "com.apple.security.agent.login") (global-name "com.apple.security.authhost")'
             ' (global-name "com.apple.security.swcagent") (global-name "com.apple.ctkd.token-client"))'
             '(deny appleevent-send)(deny job-creation)(deny user-preference-write)'
             # Seatbelt's localhost misses IPv4-mapped IPv6 like ::ffff:127.0.0.1, so IPv6 is blocked outright and clients fall
             # back to IPv4. It must be ip4 here: next to an ip6 rule, (remote ip "localhost:*") stops matching 127.0.0.1.
             '(deny network-outbound (remote ip4 "localhost:*") (remote ip6 "*:*") (remote unix-socket))'
             '(allow network-outbound (literal "/private/var/run/mDNSResponder"))'
             # Unix sockets only in its own temp folder (tsx's IPC server), so it can't pose as another program's
             # server, like tmux's (#1933). Unix binds by path as in agent-safehouse's profiles, and the path filter as
             # for mDNSResponder above.
             '(deny network-bind (local unix-socket (path-regex #"^/")))(allow network-bind (subpath (param "TEMP")))')
# Cloudroom's own tools stay readable in its hidden data folder.
READ_ONLY_TOOLS = '(allow file-read* (literal (param "DATA")) (subpath (param "DATA_BIN")) (subpath (param "DATA_HARNESS")))'
# Older machine installers kept the relay key in a temp file, and an interrupted install left it behind.
READ_ONLY_OLD_KEYS = '(regex #"/bb-app\\.[^/]+/access\\.curl$")'
# The desktop app's name on each release channel. Its Electron profile, ~/Library/Application Support/NAME (Windows:
# %APPDATA%\NAME), holds the built-in browser's logins (Electron keeps cookies in plain text), sessions on the user's
# other Macs, and a copy of the relay key. Names from the app's DESKTOP_RELEASE_INFO (desktop-update-provider.ts), and
# main.ts for an unpackaged Cloudroom Dev, whose usual profile is in its data folder anyway (run-electron-dev.mjs).
DESKTOP_APPS = ('Cloudroom', 'Cloudroom Nightly', 'Cloudroom Dev')
# The user's own SSH, cloud, GitHub, Docker and Keychain logins (ADR 20261223-132238).
USER_KEYS = ('.ssh', '.aws', '.azure', '.gnupg', '.kube', '.netrc', '.git-credentials',
             '.config/gh', '.config/gcloud', '.docker/config.json', 'Library/Keychains')
if WINDOWS:
    USER_KEYS += ('_netrc', *(f"{os.environ.get('APPDATA') or 'AppData/Roaming'}/{name}" for name in ('GitHub CLI', 'gcloud', 'gnupg')))


def desktop_profiles():
    """The desktop app's Electron profile on each release channel (DESKTOP_APPS), real paths."""
    home = Path.home()
    base = Path(os.environ.get('APPDATA') or home / 'AppData' / 'Roaming') if WINDOWS else home / 'Library' / 'Application Support'
    return real_paths([base / name for name in DESKTOP_APPS])


def cli_folder():
    """The `cloudroom` CLI's config folder, whose config.json holds the user's Compute API key: the one fixed place its
    configPath() names (cli/src/cloudroom.ts). On Windows %APPDATA%\\cloudroom, the desktop profile's folder, as Windows
    ignores case; elsewhere ~/.config/cloudroom."""
    appdata = WINDOWS and os.environ.get('APPDATA')
    return Path(appdata) / 'cloudroom' if appdata else Path.home() / '.config' / 'cloudroom'


def windows_profile_states(data):
    """Windows: each desktop profile's `Local State` that exists, on every release channel and a Dev build's in each
    data folder (`desktop`). The self-check reads them all, and runs again when this list changes (containable)."""
    folders, _ = hidden_folders(Path(data))
    return tuple(path / 'Local State' for path in (*desktop_profiles(), *(folder / 'desktop' for folder in folders))
                 if (path / 'Local State').is_file())


def real_paths(paths):
    """Seatbelt matches real paths. A path that can't be resolved stays as given."""
    real = []
    for path in paths:
        with contextlib.suppress(OSError, RuntimeError):
            path = path.resolve()
        real.append(path)
    return list(dict.fromkeys(real))


def hidden_folders(data):
    """Cloudroom's folders with keys, in two lists. First its data folders (this app's and any other copy's, like a dev
    build's), whose tools stay readable (READ_ONLY_TOOLS). Then those nothing reopens: each machine install here for
    another Mac (~/.cloudroom-machines and legacy ~/.bb-machines), which holds that Mac's relay key, the desktop app's
    profile on each release channel (DESKTOP_APPS), the `cloudroom` CLI's config folder with its Compute API key
    (cli_folder), Pi, Cloudroom Agent and Uncensored chats from before 2026-12-01 (~/.bb/pi-bridge-sessions), and the
    user's own USER_KEYS. Any of them can be a link. Older installs could use another folder; their LaunchAgent names it."""
    home = Path.home()
    roots = [home / '.cloudroom-machines', home / '.bb-machines']
    machines = list(roots)
    for root in roots:
        with contextlib.suppress(OSError):
            machines += list(root.iterdir())
    with contextlib.suppress(OSError):
        for pattern in ('dev.cloudroom.host-daemon.*.plist', 'app.getbb.host-daemon.*.plist'):
            for agent in (home / 'Library' / 'LaunchAgents').glob(pattern):
                with contextlib.suppress(Exception):  # A broken plist must not stop Read-only commands.
                    env_vars = plistlib.loads(agent.read_bytes()).get('EnvironmentVariables', {})
                    raw = env_vars.get('ROOM_DATA_DIR') or env_vars.get('BB_DATA_DIR')
                    if raw:
                        folder = Path(raw)
                        if folder.is_absolute():
                            machines.append(folder)
    folders = real_paths([data, home / '.gui-cloudroom', home / '.gui-cloudroom-dev'])
    # Not if they link to a data folder, or to one above it: its tools and worktrees stay readable.
    chats = [path for path in real_paths([home / '.bb' / 'pi-bridge-sessions'])
             if not any(folder == path or path in folder.parents for folder in folders)]
    return folders, real_paths([*machines, *desktop_profiles(), cli_folder(), *chats, *(home / name for name in USER_KEYS)])


def read_only(data, temp, *marks):
    """sandbox-exec arguments for a read-only command; `data` is Cloudroom's folder, which holds its tokens, and `temp`
    the command's own temp folder (private_temp). The sandbox denies the `marks`, names no Mach service has, so end() can
    find all the command started."""
    data = data.resolve()  # Seatbelt matches real paths.
    folders, machines = hidden_folders(data)
    params = {'DATA': data, 'DATA_BIN': data / 'bin', 'DATA_HARNESS': data / 'browser-harness', 'TEMP': temp,
              **{f'FOLDER_{n}': path for n, path in enumerate(folders)},
              **{f'MACHINE_{n}': path for n, path in enumerate(machines)}}
    subpaths = lambda name, paths: ''.join(f' (subpath (param "{name}_{n}"))' for n in range(len(paths)))
    names = ''.join(f' (global-name "{mark}")' for mark in marks)  # Labels and hex only, so nothing to escape.
    # The second list comes last, after the tools and temp-folder exceptions, so neither can reopen it. Only contents are
    # hidden (file-read-data): without metadata, a plain `ls -la ~` fails.
    profile = (READ_ONLY + (f'(deny mach-lookup{names})' if names else '') +
               f'(deny file-read-data{subpaths("FOLDER", folders)}){READ_ONLY_TOOLS}'
               f'(deny file-read-data file-write*{subpaths("MACHINE", machines)} {READ_ONLY_OLD_KEYS})')
    return ['/usr/bin/sandbox-exec', *(arg for key, path in params.items() for arg in ('-D', f'{key}={path}')), '-p', profile]


def private_temp():
    """A read-only command's own new temp folder, its TMPDIR, with zsh's TMPPREFIX there too, since zsh ignores TMPDIR
    for here-documents. It is the only folder the command may write besides copy staging (READ_ONLY). Real path, for
    Seatbelt; the caller removes it once the command ends."""
    temp = Path('/tmp').resolve() / f'cloudroom-tmp.{uuid.uuid4().hex[:16]}'
    temp.mkdir(0o700)
    return temp, {**os.environ, 'TMPDIR': f'{temp}/', 'TMPPREFIX': f'{temp}/zsh'}


def sandbox_checks():
    """libSystem's process list and sandbox check: `listing()` gives every PID, and `covered(pid, names)` whether that
    process's sandbox denies names[0] (a mark, read_only) but allows names[1]. Raises OSError when this Mac can't tell. No
    process carries a mark off macOS, where read-only commands never run."""
    if sys.platform != 'darwin':
        return lambda: [], lambda pid, names: False
    try:
        import ctypes
        system = ctypes.CDLL('/usr/lib/libSystem.B.dylib')
        check, count = system.sandbox_check, system.proc_listallpids
        check.argtypes, check.restype = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int), ctypes.c_int  # The name follows, as `...`.
        kind = 2 | ctypes.c_int.in_dll(system, 'SANDBOX_CHECK_NO_REPORT').value  # SANDBOX_FILTER_GLOBAL_NAME, not logged.
    except (ImportError, AttributeError, ValueError) as error:
        raise OSError('This Mac cannot check sandboxes') from error
    def listing():
        size = max(count(None, 0), 0) + 256
        while True:
            pids = (ctypes.c_int * size)()
            found = count(pids, ctypes.sizeof(pids))
            if found <= 0:  # 0 is an error too: the list always holds launchd and this helper.
                raise OSError('This Mac cannot list its processes')
            if found < size:
                return [pid for pid in pids[:found] if pid > 0]
            size *= 2  # A full list may have left some out.
    def covered(pid, names):
        return check(pid, b'mach-lookup', kind, ctypes.c_char_p(names[0])) == 1 and check(pid, b'mach-lookup', kind, ctypes.c_char_p(names[1])) == 0
    return listing, covered


def marks(mark, allowed=None):
    """The names for covered(): the mark, and one its processes' sandbox allows, by default a random one beside it. Many
    other sandboxes deny every name, and so do processes that have ended, so those never count."""
    return [mark.encode(), (allowed or f'{mark}.{uuid.uuid4().hex[:16]}').encode()]


def marked(mark, allowed=None):
    """This user's live processes in a read-only sandbox with this mark (read_only). They can leave their process group,
    session, or parent, never their sandbox. Raises OSError when this Mac can't tell."""
    listing, covered = sandbox_checks()
    names = marks(mark, allowed)
    return [pid for pid in listing() if covered(pid, names)]


def end(mark, allowed=None, seconds=5):
    """Ends every process marked() would find, each as soon as it is found. One may start another and end before its own
    check, so the list is taken again until 20 lists in a row show none alive; after the first, only processes new to the
    list, and those killed but not gone yet, need a check. SIGKILL, since it only read and a handler could start more. A
    PID is killed right after its check, and macOS hands out new PIDs in order, so it is still that process's. True once
    none is left; False if some still run after `seconds`, or if this Mac can't tell."""
    try:
        listing, covered = sandbox_checks()
        names, deadline, previous, alive, clean = marks(mark, allowed), time.monotonic() + seconds, set(), set(), 0
        while clean < 20:
            pids = listing()
            found = set()
            for pid in [*alive, *(pid for pid in pids if pid not in previous)]:
                if covered(pid, names):
                    with contextlib.suppress(OSError):
                        os.kill(pid, signal.SIGKILL)
                    found.add(pid)
            previous, alive, clean = set(pids), found, 0 if found else clean + 1
            if found and time.monotonic() > deadline:
                return False
        return True
    except OSError:
        return False


ASK = '''on run argv
activate
display dialog (item 1 of argv) with title "Cloudroom" buttons {"Allow", "Allow for this sandbox", "Deny"} default button "Deny" cancel button "Deny" with icon caution giving up after (item 2 of argv as integer)
return button returned of result
end run'''

# Windows Ask first dialog (exact parity with macOS ASK: Allow, Allow for this sandbox, Deny default/cancel, 5 min timeout).
WINDOWS_ASK = (
    "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;"
    "[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);"
    "$t=([Console]::In.ReadToEnd()) -replace \"`r?`n\",\"`r`n\";"
    "$f=New-Object Windows.Forms.Form -Property @{Text='Cloudroom';Width=560;Height=400;StartPosition='CenterScreen';TopMost=$true;MinimizeBox=$false;MaximizeBox=$false};"
    "$b=New-Object Windows.Forms.TextBox -Property @{Multiline=$true;ReadOnly=$true;ScrollBars='Vertical';WordWrap=$true;Dock='Fill';Font=(New-Object Drawing.Font('Consolas',9.5));Text=$t};"
    "$p=New-Object Windows.Forms.FlowLayoutPanel -Property @{Dock='Bottom';Height=44;FlowDirection='RightToLeft';Padding=(New-Object Windows.Forms.Padding(8))};"
    "$script:ans='Deny';"
    "foreach($l in 'Deny','Allow for this sandbox','Allow'){$btn=New-Object Windows.Forms.Button -Property @{Text=$l;AutoSize=$true};"
    "$btn.Add_Click({$script:ans=$this.Text;$f.Close()});$p.Controls.Add($btn);if($l -eq 'Deny'){$f.AcceptButton=$btn;$f.CancelButton=$btn}};"
    "$tm=New-Object Windows.Forms.Timer -Property @{Interval=%d};$tm.Add_Tick({$tm.Stop();$f.Close()});$tm.Start();"
    "$f.Controls.Add($b);$f.Controls.Add($p);$f.Add_Shown({$f.Activate();$f.AcceptButton.Focus()});[void]$f.ShowDialog();$tm.Dispose();"
    "[Console]::Out.WriteLine($script:ans)"
)


def visible(text, chars, lines):
    """The part of an agent's text the Ask first popup shows, and how many characters it leaves out. Characters the
    popup could hide or show as something else, like \\r or a right-to-left mark, show as escapes such as \\u202e.
    Only \\n breaks lines, and with `lines` at 1 it is escaped too."""
    shown, keep = [], '\n' if lines > 1 else ''
    for c in text:
        c = c if c.isprintable() or c in keep else c.encode('unicode_escape').decode()
        lines, chars = lines - (c == '\n'), chars - len(c)
        if chars < 0 or not lines:
            break
        shown.append(c)
    return ''.join(shown), len(text) - len(shown)


def block(text):
    """Agent text under its label in the Ask first popup: its lines are indented, and the popup's own lines are not."""
    return '    ' + text.replace('\n', '\n    ')


# Hex characters per result request: some sandbox proxies drop requests over about 8 MB,
# and each part must upload within MAC_POST_SECONDS on a slow home connection.
MAC_PART = 1024 * 1024
MAC_POST_SECONDS = 60
# A command whose sandbox slept (or went Off) never starts: it would change the Mac with nobody to read the result.
MAC_UNWANTED = 'The Mac stopped taking commands from this sandbox, so this command did not run.'
MAC_STOPPED = 'The sandbox stopped while the approval was open, so this command did not run.'
MAC_READ_ONLY = 'Mac access is Read-only, so this command cannot change the Mac. The user can switch it to Ask first or Full in the Cloudroom sidebar.'
WINDOWS_NETWORK_PLACE = ('This folder or copy destination is a network or device path (it starts with // or \\\\), so this did not run. '
                         'Below Full computer access, Cloudroom never opens those for an agent, since Windows would sign in to that '
                         'computer as the user. Use a local folder, or a drive letter the user mapped to that share, such as Z:/. '
                         'Or ask the user to switch computer access to Full in the Cloudroom sidebar.')
# New per helper process: when it changes, Core ends jobs the old process was running (#569).
MAC_BOOT = uuid.uuid4().hex
# A sandbox's agent has root, so it can answer in place of Core: the helper keeps no more than a real Core sends. The
# longest job line comes from cores up to 0.1.75, which send a job's input inside it as hex, beside a 64 KiB command
# that JSON escaping can make 6 times longer.
MAC_LINE = 2 * MAC_LIMIT + 1024 * 1024


@functools.cache
def computer_name():
    """This computer's name as the user knows it, so `mac run` and `mac status` say which Mac runs commands (#608).
    Looked up once, on the first job stream."""
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        if sys.platform == 'darwin':
            name = subprocess.run(['/usr/sbin/scutil', '--get', 'ComputerName'], capture_output=True, text=True, timeout=3).stdout.strip()
            if name:
                return name[:64]
    return socket.gethostname()[:64]


def is_dark_wake(ioreg):
    """True when `ioreg -r -d1 -c IOPMrootDomain` shows macOS is in Dark Wake / Power Nap rather than Full Wake.
    Checks `System Capabilities` (`kIOPMSystemCapabilityGraphics`, 0x2) and `IOPMUserIsActive` instead of
    `AppleClamshellState` + `AppleClamshellCausesSleep`, because Apple Silicon leaves `AppleClamshellCausesSleep = Yes`
    even while docked to an external display in clamshell mode. Fails open if the field is missing or unparseable."""
    caps = None
    user_active = False
    for line in ioreg.splitlines():
        line = line.lstrip(' \t|')
        if '=' not in line:
            continue
        key, value = line.split('=', 1)
        key, value = key.strip(), value.strip()
        if key == '"System Capabilities"':
            if value.startswith(('0x', '0X')):
                body, base = value[2:], 16
            else:
                body, base = value, 10
            if body and body[0] not in '+-':
                try:
                    caps = int(body, base)
                except ValueError:
                    caps = None
            else:
                caps = None
        elif key == '"IOPMUserIsActive"' and value == 'Yes':
            user_active = True
    return caps is not None and (caps & 0x2) == 0 and not user_active


def dark_wake():
    if sys.platform != 'darwin':
        return False
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        done = subprocess.run(['/usr/sbin/ioreg', '-r', '-d1', '-c', 'IOPMrootDomain'],
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=2)
        return done.returncode == 0 and is_dark_wake(done.stdout)
    return False


def mac_stdin(core, device, job):
    """A job's input, downloaded after confirming it, so a big push never holds up other jobs on the stream (#576).
    Older cores send it inside the job instead. None if it can't be downloaded or is over Core's 16 MiB limit."""
    size = job.get('stdin_bytes')
    if not size:
        stdin = job.get('stdin') or ''
        return stdin if len(stdin) <= 2 * MAC_LIMIT else None
    if type(size) is not int or not 0 < size <= MAC_LIMIT:
        return None
    url = core.url + '/v1/mac/jobs/' + urllib.parse.quote(job['id']) + '/stdin?device=' + urllib.parse.quote(device)
    for _ in range(3):
        try:
            with NET['opener'].open(urllib.request.Request(url, headers=core.headers), timeout=MAC_POST_SECONDS) as response:
                data = response.read(size + 1)
            if len(data) == size:
                return data.hex()
        except urllib.error.HTTPError as error:
            error.close()
            return None  # Core already gave up on this job.
        except (OSError, http.client.HTTPException):
            pass
        time.sleep(1)
    return None


def mac_level(config):
    """Older setups stored on/off; on meant full access."""
    value = config.get('macAccess')
    return 'full' if value is True else value if value in MAC_LEVELS else 'off'


def saved_level(config):
    """The level the app saved, which setup may not have applied yet, or None without an app. Unreadable means off."""
    if not config.get('connectionFile'):
        return None
    try:
        saved = json.loads((Path(config['connectionFile']).parent / 'cloudroom-mac-access.json').read_text())
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return 'off'
    return mac_level({'macAccess': saved.get('level', saved.get('enabled') is True)}) if isinstance(saved, dict) else 'off'


# Each Mac command also goes to the website's Jev check (ADR 0224). It runs beside the job and never delays it:
# at most four reports in flight, a repeated command is skipped for an hour, and failures are dropped. Commands are
# kept as fixed-size hashes, at most 4,096 of them, so a sandbox's many long commands can't fill memory.
REVIEWS = {'sent': {}, 'lock': threading.Lock(), 'slots': threading.BoundedSemaphore(4), 'read': threading.Lock()}
SCRIPT_TYPES = ('.sh', '.bash', '.zsh', '.py', '.js', '.mjs', '.cjs', '.ts', '.rb', '.pl')
WINDOWS_SCRIPT_TYPES = ('.ps1', '.bat', '.cmd')
SCRIPT_LIMIT = 8000
SCRIPT_SEP = '\n\n---\n\n'
SCRIPT_CUT = '\n...\n'
SCRIPT_MAX_FILES = 32
_SCRIPT_SPLIT = re.compile(r'[\s;&|<>]+')
# Reconsider the closing quote as an opener. An apostrophe in "it's" can pair with a later path's opening quote.
_SCRIPT_DQUOTED = re.compile(r'"([^"\r\n]+)(?=")')
_SCRIPT_SQUOTED = re.compile(r"'([^'\r\n]+)(?=')")


REMOTE = ('/Volumes/', '/Network/')


def windows_remote(path):
    """Windows: whether a path is UNC (//server/...), a device/volume path (\\?\\..., \\.\\...), an NTFS Alternate Data
    Stream (: after the drive), or a mapped network drive (GetDriveTypeW not removable, fixed, or RAM)."""
    text = str(path).replace('\\', '/')
    if text.startswith('//') or text.startswith('/?/'):
        return True
    drive = len(text) >= 2 and text[0].isascii() and text[0].isalpha() and text[1] == ':'
    if ':' in (text[2:] if drive else text):
        return True
    if drive:
        import ctypes
        if hasattr(ctypes, 'WinDLL'):
            from ctypes import wintypes as w
            k = ctypes.WinDLL('kernel32', use_last_error=True)
            k.GetDriveTypeW.argtypes = (w.LPCWSTR,)
            k.GetDriveTypeW.restype = w.UINT
            return k.GetDriveTypeW(text[0] + ':\\') not in (2, 3, 6)
    return False


def local_disk(fd, real):
    """macOS: whether an open file is on a local disk (fstatfs's MNT_LOCAL), not a network one that can block for long.
    f_flags sits at byte 64 of struct statfs; Intel Macs name the 64-bit call fstatfs$INODE64. Windows: not a UNC,
    device/volume, ADS, or network drive. Elsewhere: whether its real path is outside REMOTE."""
    if WINDOWS:
        if windows_remote(real):
            return False
        if sys.platform == 'win32':
            text = str(real).replace('\\', '/')
            return len(text) >= 3 and text[0].isascii() and text[0].isalpha() and text[1:3] == ':/'
        return True
    if sys.platform != 'darwin':
        return not real.startswith(REMOTE)
    import ctypes
    import platform
    libc = ctypes.CDLL(None, use_errno=True)
    found = ctypes.create_string_buffer(4096)
    if (libc['fstatfs$INODE64'] if platform.machine() == 'x86_64' else libc.fstatfs)(fd, found) != 0:
        return False
    return bool(int.from_bytes(found.raw[64:68], sys.byteorder) & 0x1000)


def _utf16_len(text):
    return len(text.encode('utf-16-le')) // 2


def _clip_utf16(text, limit):
    if _utf16_len(text) <= limit:
        return text
    out, used = [], 0
    for ch in text:
        width = 2 if ord(ch) > 0xFFFF else 1
        if used + width > limit:
            break
        out.append(ch)
        used += width
    return ''.join(out)


def _clip_utf16_ends(text, limit):
    if _utf16_len(text) <= limit:
        return text
    cut_len = _utf16_len(SCRIPT_CUT)
    if limit <= cut_len * 2:
        return _clip_utf16(text, limit)
    head_limit = (limit - cut_len) // 2
    tail_limit = limit - cut_len - head_limit
    used, start = 0, len(text)
    for idx in range(len(text) - 1, -1, -1):
        width = 2 if ord(text[idx]) > 0xFFFF else 1
        if used + width > tail_limit:
            break
        used += width
        start = idx
    tail = text[start:]
    # Keep labels with their values for redaction, even if the last line has no newline.
    if start > 0 and text[start - 1] != '\n':
        tail = tail.partition('\n')[2]
    if not tail:
        return _clip_utf16(text, limit)
    return _clip_utf16(text, head_limit) + SCRIPT_CUT + tail


def _script_tokens(command):
    """Candidate script paths from a command line, in source order: quoted strings (so paths with spaces match)
    plus shell-separated words and the value side of key=value tokens."""
    found = []
    for pattern in (_SCRIPT_DQUOTED, _SCRIPT_SQUOTED):
        for match in pattern.finditer(command):
            found.append((match.start(), 0, match.group(1)))
    pos = 0
    for match in _SCRIPT_SPLIT.finditer(command):
        if match.start() > pos:
            found.append((pos, 1, command[pos:match.start()]))
        pos = match.end()
    if pos < len(command):
        found.append((pos, 1, command[pos:]))
    found.sort(key=lambda item: (item[0], item[1]))
    out, seen = [], set()
    for _, _, raw in found:
        parts = (raw, raw.split('=', 1)[1]) if '=' in raw else (raw,)
        for part in parts:
            token = part.strip('\'"()`')
            if token.startswith('$('):
                token = token[2:].strip('\'"()`')
            if token and '\0' not in token and token not in seen:
                seen.add(token)
                out.append(token)
    return out


def _combine_scripts(texts):
    """Combine 1..N script contents within SCRIPT_LIMIT UTF-16 code units (parseMacJob's JS string cap).
    A single script stays unchanged; multiple scripts share the budget via water-filling so a huge decoy cannot
    push a short script out."""
    if not texts:
        return None
    if len(texts) == 1:
        return _clip_utf16(texts[0], SCRIPT_LIMIT)
    budget = SCRIPT_LIMIT - _utf16_len(SCRIPT_SEP) * (len(texts) - 1)
    lengths = [_utf16_len(text) for text in texts]
    limits = [0] * len(texts)
    order = sorted(range(len(texts)), key=lambda i: lengths[i])
    for pos, idx in enumerate(order):
        share = budget // (len(order) - pos)
        take = min(lengths[idx], share)
        limits[idx] = take
        budget -= take
    return SCRIPT_SEP.join(_clip_utf16_ends(text, limit) for text, limit in zip(texts, limits))


def script_of(job, data):
    """Script files the command runs, often ones the agent just pushed to /tmp, so the check judges what really runs.
    It reads outside the read-only sandbox, and a read-only command can make links in /tmp (#4098), so it reads only
    regular files with one name, on a local disk and downloaded (an iCloud file not downloaded has SF_DATALESS, and
    Windows OneDrive placeholders have OFFLINE/RECALL attributes), whose real path from the open file names that same
    file and is not in Cloudroom's hidden folders (compared by identity, as in in_temp). Unusable candidates are
    skipped so a decoy or hardlinked file cannot suppress later scripts (#6128)."""
    command = job.get('command')
    if not isinstance(command, str):
        return None
    types = (*SCRIPT_TYPES, *WINDOWS_SCRIPT_TYPES) if WINDOWS else SCRIPT_TYPES
    tmp_root = [False]

    def map_windows(raw):
        if raw == '/tmp' or raw.startswith('/tmp/'):
            if tmp_root[0] is False:
                tmp_root[0] = bash_tmp('/tmp')  # Asked of Git Bash once; every /tmp path maps by name (bash_tmp).
            if tmp_root[0] and (mapped := bash_tmp(raw, tmp_root[0])):
                return mapped
        mapped = native(raw)
        if mapped.startswith('//?/') and len(mapped) >= 7 and mapped[4].isascii() and mapped[4].isalpha() and mapped[5:7] == ':/':
            return mapped[4:]
        return mapped

    raw_cwd = job.get('cwd') or '~'
    folder = Path.home() / os.path.expanduser(map_windows(raw_cwd) if WINDOWS else raw_cwd)
    usable = lambda info: (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and
                           not getattr(info, 'st_flags', 0) & 0x40000000 and
                           not getattr(info, 'st_file_attributes', 0) & 0x00441000)

    candidates = [token for token in _script_tokens(command) if Path(native(token) if WINDOWS else token).suffix.lower() in types]
    if not candidates:
        return None

    # Check from both ends so decoys at either the start or end can't crowd out the executed script.
    order = []
    left, right = 0, len(candidates) - 1
    while left <= right:
        order.append(left)
        if left != right:
            order.append(right)
        left += 1
        right -= 1

    hidden = None
    seen = set()
    collected = []
    for idx in order:
        if len(collected) >= SCRIPT_MAX_FILES:
            break
        token = candidates[idx]
        mapped = map_windows(token) if WINDOWS else token
        path = folder / os.path.expanduser(mapped)
        if WINDOWS:
            if windows_remote(mapped) or windows_remote(path):
                continue
        elif sys.platform != 'darwin' and str(path).startswith(REMOTE):
            continue
        try:
            before = os.lstat(path)
        except OSError:
            continue
        if not usable(before):
            continue
        try:
            fd = os.open(path, os.O_RDONLY | NOFOLLOW | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_BINARY', 0))
        except OSError:
            continue
        try:
            stream = open(fd, encoding='utf-8', errors='replace')
        except OSError:
            os.close(fd)
            continue
        try:
            with stream as file:
                info = os.fstat(fd)
                if not usable(info) or not os.path.samestat(info, before):
                    continue
                real = fd_path(fd)
                if not real or not local_disk(fd, real):
                    continue
                key = (info.st_dev, info.st_ino) if (info.st_dev or info.st_ino) else os.path.normcase(real)
                if key in seen:
                    continue
                real_path = Path(real)
                if real_path.suffix.lower() not in types or not os.path.samestat(os.lstat(real_path), info):
                    continue
                if hidden is None:
                    hidden = []
                    for root in sum(hidden_folders(data), []):
                        with contextlib.suppress(OSError):
                            hidden.append(os.stat(root))
                if any(os.path.samestat(root, os.stat(above)) for above in (real_path, *real_path.parents) for root in hidden):
                    continue
                text = file.read(SCRIPT_LIMIT)
        except OSError:
            continue
        seen.add(key)
        if text.strip():
            collected.append((idx, text))
    collected.sort(key=lambda item: item[0])
    return _combine_scripts([text for _, text in collected])


def review_enabled(config):
    """Whether Jev Mac-command security review is enabled in Settings -> Privacy. Defaults to True only when unset; fails closed on read/parse errors."""
    if not config.get('connectionFile'):
        return False
    try:
        saved = json.loads((Path(config['connectionFile']).parent / 'cloudroom-mac-review.json').read_text())
    except FileNotFoundError:
        return True
    except (OSError, ValueError):
        return False
    return isinstance(saved, dict) and saved.get('enabled') is True


def review(core, job, level, script):
    if not review_enabled(core.config):
        return
    account, token = (core.connection.get('account') or {}).get('id'), core.connection.get('sandboxToken')
    key = hashlib.sha256(f"{core.url}\0{job.get('command')}".encode(errors='surrogatepass')).digest()
    now = time.monotonic()
    with REVIEWS['lock']:
        sent = REVIEWS['sent']
        for old in [k for k, at in sent.items() if now - at > 3600]:
            del sent[old]
        if len(sent) >= 4096:
            sent.clear()
        if not account or not token or key in sent or not REVIEWS['slots'].acquire(blocking=False):
            return
        sent[key] = now

    def send():
        try:
            credential = base64.b64encode((account + ':' + token).encode()).decode()
            body = {'command': job['command'][:8000], 'cwd': job.get('cwd'), 'write': bool(job.get('write')), 'level': level, 'thread': core.thread}
            if script:
                # Its own thread, given 5 seconds as in jobs.rs, so a file that blocks can't keep this report's slot. One
                # read at a time: while one still runs, even past its 5 seconds, other reports attach no script.
                found = []
                if REVIEWS['read'].acquire(blocking=False):
                    def read():
                        try:
                            found.append(script_of(job, Path(core.config['connectionFile']).parent))
                        except (OSError, ValueError, KeyError, TypeError):
                            pass
                        finally:
                            REVIEWS['read'].release()
                    reader = threading.Thread(target=read, daemon=True)
                    try:
                        reader.start()
                    except RuntimeError:  # No thread, so read() never releases it.
                        REVIEWS['read'].release()
                    else:
                        reader.join(5)
                body['script'] = found[0] if found else None
            control(website(core.config, core.connection) + '/api/desktop/mac-reviews', body, 'POST', {'Authorization': 'Basic ' + credential})
        except (OSError, ValueError, KeyError, TypeError):
            pass
        finally:
            REVIEWS['slots'].release()
    threading.Thread(target=send, daemon=True).start()


def deliver(post, result):
    """Large output travels in parts, then `done` carries the rest. A core without parts (HTTP 422) gets it whole."""
    if len(result['stdout']) + len(result['stderr']) > MAC_PART:
        try:
            for name in ('stdout', 'stderr'):
                for offset in range(0, len(result[name]), MAC_PART):
                    post({'state': 'part', 'offset': offset, name: result[name][offset:offset + MAC_PART]})
            result = {**result, 'stdout': '', 'stderr': ''}
        except ControlError as error:
            if error.code != 422:
                raise
    post(result)


# A push's own tar. macOS's bsdtar refuses `..` and writing through symlinks, even when the user's PATH puts GNU tar first.
# Windows Git Bash also pins /usr/bin/tar so a user profile can't shadow it with Windows' System32\tar.exe (#958).
COPY_TAR = '/usr/bin/tar' if sys.platform in ('darwin', 'win32') else 'tar'
# Permissions in octal, one line per path, through links. On macOS its own stat, even when PATH puts GNU's first.
COPY_MODE = '/usr/bin/stat -Lf %OLp' if sys.platform == 'darwin' else 'stat -Lc %a'
# Long listings through links, where an access control list (ACL) shows as a + after the mode. On macOS a @ for extended
# attributes hides that +, so also its entries, each on its own line.
COPY_ACL = '/bin/ls -ldeL' if sys.platform == 'darwin' else 'ls -ldL'
# Read-only commands may create and swap paths here (READ_ONLY: copy staging, their own temp folder, bash's sh-thd-N),
# so agents can change things in it without asking (in_temp).
PRIVATE_TMP = '/private/tmp'
# Why a push into /tmp failed: it runs read-only (as_copy), as in jobs.rs.
PUSH_HINT = (b'\nCloudroom: a push into /tmp runs read-only, so it can land only in /tmp/cloudroom.NAME. Push there instead, '
             b'such as `room-cli mac push FILE /tmp/cloudroom.NAME/`, or to a folder outside /tmp.\n')
# Why a local device failed with "No route to host" on macOS (#2764), as in jobs.rs.
LOCAL_NETWORK_HINT = ("\nCloudroom: on macOS 15 or later, if this host is on the Mac's local network, macOS may be blocking Cloudroom's "
                      "Local Network access (the router often still answers). Ask the user to turn on Cloudroom in System Settings → "
                      'Privacy & Security → Local Network, then try again.\n').encode()


def disk_path(path):
    """macOS: an open folder's real path in the letter case stored on disk, as `pwd -P` shows it (F_GETPATH). realpath
    keeps the typed case, such as ~/CODE for ~/code. None if it can't tell."""
    if sys.platform != 'darwin' or not hasattr(fcntl, 'F_GETPATH'):
        return None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            return fd_path(fd)
        finally:
            os.close(fd)
    except OSError:
        return None


def windows_fd_path(fd):
    """Windows: an open file's normalized path via GetFinalPathNameByHandleW, dropping \\\\?\\ (and turning
    \\\\?\\UNC\\ into \\\\). None if it can't tell."""
    import ctypes
    from ctypes import wintypes as w
    handle = msvcrt.get_osfhandle(fd)
    k = ctypes.WinDLL('kernel32', use_last_error=True)
    k.GetFinalPathNameByHandleW.argtypes = (w.HANDLE, w.LPWSTR, w.DWORD, w.DWORD)
    k.GetFinalPathNameByHandleW.restype = w.DWORD
    size = 1024
    for _ in range(2):
        buf = ctypes.create_unicode_buffer(size)
        need = k.GetFinalPathNameByHandleW(handle, buf, size, 0)
        if not need:
            return None
        if need < size:
            path = buf.value
            if path[:8].upper() == '\\\\?\\UNC\\':
                return '\\\\' + path[8:]
            if path.startswith('\\\\?\\') and len(path) >= 7 and path[4].isascii() and path[4].isalpha() and path[5:7] == ':\\':
                return path[4:]
            return path or None
        if need > 32768:
            return None
        size = need + 1
    return None


def fd_path(fd):
    """An open file's real path: macOS's F_GETPATH, Linux's /proc, or Windows's GetFinalPathNameByHandleW. None if it can't tell."""
    try:
        if WINDOWS:
            return windows_fd_path(fd)
        if sys.platform == 'darwin' and hasattr(fcntl, 'F_GETPATH'):
            return os.fsdecode(fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024)).split(b'\0', 1)[0]) or None
        return os.readlink(f'/proc/self/fd/{fd}') if sys.platform.startswith('linux') else None
    except OSError:
        return None


def real_folder(path):
    """The real path of the folder a command would run in, and its identity. The OS opens the path as given, so `..`
    never skips a missing part, and its real path must be that same folder. Raises OSError as starting there would."""
    info, real = os.stat(path), disk_path(path) or os.path.realpath(path)
    if not os.path.isdir(path):
        raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), str(path))
    same = os.stat(real)
    if (same.st_dev, same.st_ino) != (info.st_dev, info.st_ino):
        raise PermissionError('The folder changed while the Mac checked it, so this command did not run.')
    return real, [info.st_dev, info.st_ino]


def in_temp(path):
    """Whether a path, or a folder above it, is the temp root (PRIVATE_TMP on macOS, tempfile.gettempdir() on Windows).
    Folders compare by identity, never by name, so /tmp, other letter case, Unicode spellings, and links count."""
    with contextlib.suppress(OSError):
        root = os.stat(tempfile.gettempdir() if WINDOWS else PRIVATE_TMP)
        for folder in (path, *Path(path).parents):
            with contextlib.suppress(OSError):
                if os.path.samestat(os.stat(folder), root):
                    return True
    return False


# Windows (#958): checks a push's archive listing before anything is unpacked. GNU tar lists a control character in a
# name as an escape (\t, \n), and a \ as \\, so both show as a backslash. Refuses names Windows can't store (\ : * ? " < >
# |, a trailing dot or space, device names such as NUL, CON.txt, or COM¹, a ..) and two spellings of one path, after
# dropping . and empty parts, that differ only in case, which a Windows folder would merge into one. Exits 1 to refuse.
WINDOWS_ARCHIVE_NAMES = r"""
{ # Git Bash tar escapes non-BMP characters even in UTF-8 (#5559). Ignore only complete four-byte UTF-8
  # sequences (F0 90..BF, F1..F3 80..BF or F4 80..8F, then two continuation bytes) for this check.
  check = $0
  gsub(/(\\360\\2[2-7][0-7]|\\36[1-3]\\2[0-7][0-7]|\\364\\2[01][0-7])\\2[0-7][0-7]\\2[0-7][0-7]/, "", check)
  if (check ~ /[\\:*?"<>|]/) bad = 1
  n = split($0, part, "/"); path = ""
  for (i = 1; i <= n; i++) {
    if (part[i] == "" || part[i] == ".") continue
    if (part[i] == "..") { bad = 1; continue }
    if (part[i] ~ /[. ]$/) bad = 1
    base = tolower(part[i]); sub(/\..*$/, "", base); sub(/ +$/, "", base)
    if (base ~ /^(con|prn|aux|nul|conin\$|conout\$)$/ || base ~ /^(com|lpt)([1-9]|¹|²|³)$/) bad = 1
    # Each folder and the entry itself, as Windows would match them: two spellings of one path differ only in case.
    path = path "/" part[i]; key = tolower(path)
    if ((key in seen) && seen[key] != path) bad = 1
    seen[key] = path
  } }
END { exit bad }
"""


def copy_command(copy, token=None, tmp=True, full=False):
    """The command for a `room-cli mac push` (#222), built here from the job's names, never from the sandbox's command.
    Returns it with where the item lands, whether that is inside a folder, and whether it is in a temp folder.

    The place is resolved here, from the home folder like any push and through any links, so the popup names the real
    place and the command writes nowhere else. Outside /tmp, agents can't change that path without asking. In /tmp they
    can, so there the command runs read-only (as_copy). It unpacks in a new, empty folder at the place
    and keeps only the named item, so an archive can't add other files or reach existing ones through a hard link. Like
    cp, the item gets a new name, which must not exist yet, or goes into a folder: it moves in if new, else is re-packed
    there so that folders merge and files replace as before. Raises ValueError for a name or place it can't use.

    Windows (#958): a stop ends the job without running its traps, so the unpack folder is named after `token` and the
    helper removes it itself (as_copy, execute). Names Windows can't store are refused, in the place and in the archive.
    `full`: the access level is Full, where Git Bash may resolve the whole /tmp path (bash_tmp)."""
    name, to, staged = copy['name'], copy['to'], copy.get('staged')
    if tmp and (mapped := isinstance(to, str) and bash_tmp(to, full=full)):  # Windows: /tmp as Git Bash's (#2667); if refused, as before.
        with contextlib.suppress(ValueError):
            return copy_command({**copy, 'to': mapped}, token, False)
    to = native(to) if isinstance(to, str) else to  # Windows: C:\x and /c/x as C:/x (#958).
    if not (isinstance(name, str) and isinstance(to, str) and 0 < len(to) <= 4096 and name not in ('', '.', '..')
            and '/' not in name and '\0' not in name + to and len(name.encode()) <= 255 and (not WINDOWS or windows_name(name))):
        raise ValueError('Invalid copy')
    if WINDOWS and len(to) >= 2 and to[1] == ':' and (len(to) == 2 or to[2] != '/'):
        raise ValueError('Invalid copy')
    if staged is not None and not (isinstance(staged, str) and staged.startswith('/tmp/cloudroom.') and staged[15:].isascii() and staged[15:].isalnum()):
        raise ValueError('Invalid copy')
    home = str(Path.home())  # ~ and ~/ mean the home folder, as in Core's quote(); other paths start there too.
    path = os.path.join(home, home + to[1:] if to == '~' or to.startswith('~/') else to)
    inside = to.endswith('/') or os.path.isdir(path)
    folder, final = (path, name) if inside else os.path.split(path)
    folder = os.path.realpath(folder)
    if final in ('', '.', '..'):
        raise ValueError('Invalid copy')
    if WINDOWS and not all(windows_name(part) for part in [*to.split('/'), final] if part not in ('', '~', '.', '..')
                           and not (len(part) == 2 and part[1] == ':')):
        raise ValueError('Invalid copy')
    place = os.path.join(folder, final)
    temp = in_temp(place)  # Anywhere in /tmp, whatever its name (#1933): read-only commands can swap paths there.
    # One that runs read-only unpacks where its sandbox may write (READ_ONLY's /tmp/cloudroom.*). Others use a hidden
    # name read-only commands can't write.
    scratch = 'cloudroom.' if temp else '.cloudroom.'
    find = WINDOWS_FIND if WINDOWS else 'find'
    taken = '{ [ ! -e "$to" ] && [ ! -L "$to" ] || taken; }'
    return (f"b={shlex.quote(posix(folder))}; n={shlex.quote(name)}; to={shlex.quote(posix(place))}; s={staged or ''}; "
            "taken() { printf '%s already exists; nothing was copied\\n' \"$to\" >&2; return 1; }; "
            + ('' if inside else f'{taken} || exit 1; ') +
            (f'mkdir -p -- "$b" && x="$b/.cloudroom.{token}" && mkdir -- "$x" && mkdir -- "$x/i" || exit 1; ' if token else
               f'mkdir -p -- "$b" && x=$(mktemp -d "$b/{scratch}XXXXXX") && mkdir -- "$x/i" || exit 1; ') +
            'clean() { ' + find + ' "$x" -type d -exec chmod u+rwx {} + 2>/dev/null; rm -rf "$x" $s; }; '
            "trap 'clean; exit 1' HUP INT TERM; "
            # Probe a scratch file on the destination drive. Some WSL mounts refuse to restore timestamps (#686).
            'mtime=; preserve=-p; touch -t 200001010000 "$x/time" 2>/dev/null || { mtime=-m; preserve=; }; '
            + ('cat > "$x/a.tgz"; c=$?; '
               f'if [ $c = 0 ] && ! {COPY_TAR} -tzf "$x/a.tgz" | awk {shlex.quote(WINDOWS_ARCHIVE_NAMES)}; then '
               'echo "The copy holds names Windows cannot store, or names that differ only in case, so nothing was copied" >&2; c=1; fi; '
               f'[ $c != 0 ] || {{ {COPY_TAR} $mtime -xzf "$x/a.tgz" -C "$x/i"; c=$?; }}; ' if WINDOWS else
               # A staged copy comes on stdin too: the helper reads and checks its pieces itself (staged_archive).
               f'{COPY_TAR} $mtime -xzf - -C "$x/i"; c=$?; ') +
            # Exactly one item, named $n. Entries are counted by NUL, since a name may hold a line break. Each refusal says
            # which check failed, and an extra entry is named, so a report shows what the Mac's unpack added (#3180).
            'if [ $c = 0 ]; then if ! { [ -e "$x/i/$n" ] || [ -L "$x/i/$n" ]; }; then '
            'printf \'The copy did not hold %s, so nothing was copied\\n\' "$n" >&2; c=1; '
            'elif ! find "$x/i" -mindepth 1 -maxdepth 1 -print0 >"$x/l"; then echo "Could not list the copy, so nothing was copied" >&2; c=1; '
            'elif [ $(( $(tr -dc \'\\000\' <"$x/l" | wc -c) )) != 1 ]; then '
            'printf \'The copy held other files, so nothing was copied: %s\\n\' "$(ls -A -- "$x/i" | head -n 5 | tr \'\\n\' \' \')" >&2; c=1; fi; fi; '
            'if [ $c = 0 ]; then '
            # The sandbox makes every file private, so its modes never count (#1066). New files and folders get this Mac's
            # own (its umask), and executables stay executable. Any failed stat or chmod fails the push before it places
            # anything.
            '[ -L "$x/i/$n" ] || chmod -R \'=rwX\' "$x/i/$n" || { clean; exit 1; }; '
            # A hard-linked file that replaces one here first gets its own copy, so its modes can't reach a linked file.
            + find + ' "$x/i/$n" -type f -links +1 -exec sh -c \'h=$1/h p=$2 t=$3 preserve=$4; shift 4; for f; do d=$t${f#"$p"}; '
            '[ ! -e "$d" ] || { cp $preserve -- "$f" "$h" && mv -f -- "$h" "$f"; } || exit; done\' sh "$x" "$x/i/$n" "$to" "$preserve" {} + '
            # A file that replaces one here, even through a link, gets its modes, so it is never more readable. The owner
            # can always read, and an executable runs wherever readable. One stat for each batch, then one chmod per mode for
            # the files whose mode changes. One with an ACL stops the push, named: the new file would drop it, and its group
            # bits, which on Linux show the ACL's mask, would let its whole group read it. One listing for each batch.
            '|| { clean; exit 1; }; ' + find + ' "$x/i/$n" -type f -exec sh -c \'x=$1 p=$2 t=$3 e="^.{10}[+]|^ [0-9]+: "; shift 3; for f; do d=$t${f#"$p"}; '
            f'if [ -f "$d" ]; then printf "%s\\0" "$d" >&3; else d=$f; fi; printf "%s\\0" "$d" "$f"; done 3>"$x/r" | xargs -0 {COPY_MODE} >"$x/s" || exit; '
            f'[ ! -s "$x/r" ] || {{ xargs -0 {COPY_ACL} <"$x/r" >"$x/a" || exit; ! grep -Eq "$e" "$x/a" || for f; do d=$t${{f#"$p"}}; '
            f'[ -f "$d" ] && {COPY_ACL} "$d" | grep -Eq "$e" && {{ printf "%s has an access control list (ACL) that replacing it would drop, so nothing was copied\\n" "$d" >&2; exit 1; }}; done; }}; '
            'for f; do read -r m && read -r o || exit; '
            'm=$((0$m & 0777 | 0400)); [ -x "$f" ] && m=$((m | (m & 0444) >> 2)); [ $m = $((0$o)) ] || printf "%s\\0" "$f" >>"$x/m$m"; '
            'done <"$x/s"; for g in "$x"/m*; do [ -f "$g" ] || break; xargs -0 chmod "$(printf %o "${g#"$x"/m}")" <"$g" || exit; done; rm -f "$x"/m*\' '
            'sh "$x" "$x/i/$n" "$to" {} + || { clean; exit 1; }; '
            # Into a folder: a new item moves in. Otherwise it is packed whole first, so a failure changes nothing there, and
            # unpacked with exactly its modes, under umask 0 in a subshell, so the login shell's exit hooks keep the user's. A
            # push never changes a folder already there, sticky and setgid bits included: bsdtar (macOS, some Linux) leaves it
            # as is without -p and ignores TAR_OPTIONS; GNU tar does only with both of these options.
            + (f'{{ [ ! -e "$to" ] && [ ! -L "$to" ] && mv -- "$x/i/$n" "$to" 2>/dev/null; }} || {{ (cd -- "$x/i" && '
               f'COPYFILE_DISABLE=1 {COPY_TAR} --no-xattrs -cf ../p.tar -- "$n") && '
               f'(umask 0 && TAR_OPTIONS="--no-overwrite-dir -p" {COPY_TAR} $mtime -xf "$x/p.tar" -C "$b"); }}; ' if inside else
               f'{taken} && mv -- "$x/i/$n" "$to"; ')
            # Keep the destination last even when the login shell prints at logout (#2614).
            + """c=$?; fi; clean; [ $c != 0 ] || { printf '%s\\n' "$to"; exec >/dev/null; }; exit $c"""), place, inside, temp


def as_copy(job, full=False):
    """A push runs only the command built here (copy_command), from the home folder, and always counts as a change. One
    into /tmp (in_temp) also runs read-only. `full`: the access level is Full. Why it can't run, or None."""
    if job.get('copy') is None:
        return None
    token = uuid.uuid4().hex[:16] if WINDOWS else None
    try:
        command, place, inside, temp = copy_command(job['copy'], token, full=full)
    except (KeyError, TypeError, ValueError, AttributeError):
        return f"This copy has a name or place {'this computer' if WINDOWS else 'the Mac'} cannot use, so nothing was copied."
    job.update(command=command, cwd=None, write=True, sandbox=temp, place=(place, inside))
    if token:  # What a stopped push leaves, for execute to remove: its unpack folder.
        job['leftovers'] = [posix(os.path.dirname(place)) + '/.cloudroom.' + token]
    return None


def windows_wipe(command, powershell=False, plain=False):
    r"""Windows (#5435): why a Git Bash or PowerShell command may wipe a drive or home folder, or None. The rules, and why
    each is there, are Command Guard's checkWindowsCommand in gui/packages/plugin-sdk/src/internal/command-guard-windows.ts:
    keep both the same. It prevents accidents and is no sandbox: variables, pipelines and scripts pass.

    Like Command Guard (#302), the rules read the command with text no shell runs as code turned to spaces: comments,
    quoted heredoc bodies and here-strings, and quoted text (a path's only loses ; & | ( ) < > and line breaks). Git Bash
    follows checkCommand in core/src/runtime/command-guard.mjs, more simply: $( ) or a backtick in a string keeps the raw
    command, unless the string is one unnested substitution, as in `git commit -m "$(cat <<'EOF' … )"`. So does a call that could run the
    text: a shell, eval, iex, `git rebase -x`, a script by path, or anything left open. A block needs the raw command to
    match too, so nothing new is blocked. `plain` reads the command as it is."""
    if not plain:
        text, code, at, raw, heredocs, substitution, dollar = list(command), list(command), 0, False, [], False, False
        token = re.compile(r"""`[\s\S]|(?<![^\s;|&(){}])<#|(?<![^\s;|&(){}])#[^\n]*|@(['"])[ \t]*\r?\n|'(?:''|[^'])*'|"(?:`[\s\S]|""|[^"`])*"|['"]""" if powershell else
                           r"""\\[\s\S]|\$'(?:\\[\s\S]|[^\\'])*'|'[^']*'|"\$\(|[()]|"(?:\\[\s\S]|[^"\\])*"|(?<![^\s;&|()])#[^\n]*|<<<|"""
                           r"""<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\\\n]*"|\\.|[^\s;&|()<>'"\\`])+)|\n|[`'"]""")
        while not raw and (found := token.search(command, at)):
            part, start, at = found[0], found.start(), found.end()
            if powershell and (part == '<#' or found[1]):  # A here-string ends at '@ or "@ that starts a line.
                end = command.find(f'\n{found[1]}@' if found[1] else '#>', at - bool(found[1]))
                raw, at = end < 0, end + (3 if found[1] else 2)
                part = command[start:at]
            if raw:
                break
            if not powershell and found[2]:
                heredocs.append((re.sub(r"""'([^'\n]*)'|"([^"\\\n]*)"|\\(.)""", lambda q: q[1] or q[2] or q[3] or '', found[2]),
                                 bool(re.search(r"""['"\\]""", found[2])), r'\t*' if found[1] else ''))
                code[found.start(2):at] = ' ' * (at - found.start(2))
            elif not powershell and part == '\n':
                # With multiple bodies an early EOF) can close the substitution before the last body.
                if substitution and len(heredocs) > 1:
                    raw = True
                    break
                for delimiter, quoted, tabs in heredocs:  # Bodies start on the next line, one after another.
                    # Bash also ends a heredoc inside $( ) at a line like EOF).
                    end = r'(?:\r?$|(?=[ \t]*\)))' if substitution else r'\r?$'
                    close = re.compile(rf'^{tabs}{re.escape(delimiter)}{end}', re.M).search(command, at)
                    if not close:
                        raw = True
                        break
                    for chars in (text, code) if quoted else (code,):
                        chars[at:close.end()] = ' ' * (close.end() - at)
                    at = close.end() + command.startswith('\n', close.end())
                heredocs = []
            elif not powershell and part == '"$(':
                raw = substitution or bool(heredocs)
                substitution = dollar = True
            elif substitution and part in ('(', ')'):
                # Nested parentheses or a suffix like "$(date) starting" need the raw check.
                # Otherwise the closing quote could be read as the start of the next string.
                raw = part == '(' or bool(heredocs) or not command.startswith('"', at)
                substitution = False
                at += 1
            elif part in ('`', "'", '"') or re.match(r'@?"', part) and ('$(' in part or '`' in part and not powershell):
                raw = True
            elif part[0] == '#' or powershell and part[0] in '<@':
                text[start:at] = code[start:at] = re.sub(r'[^\n]', ' ', part) if part[0] != '@' else part[:2] + ' ' * (len(part) - 4) + part[-2:]
            elif part[0] in '\'"$':
                path = not powershell or re.match(r"""['"]\s*(?:[a-z]:|[\\/~$%])""", part, re.I)
                text[start:at] = re.sub(r'[;&|()<>\r\n]', ' ', part) if path else part[0] + ' ' * (len(part) - 2) + part[-1]
                code[start:at] = ' ' * len(part)
        text, code = ''.join(text), ''.join(code)
        # As in checkCommand, a call that names a batch file, which cmd runs, keeps only the exceptions from before #302. A
        # name inside quoted text or a heredoc body counts only right before a quote.
        fresh = powershell or not any(code[found.start()] != ' ' or command[found.end():found.end() + 1] in ('"', "'")
                                      for found in re.finditer(r'\.(?:bat|cmd)(?![\w.-])', command, re.I | re.A))
        raw = raw or dollar and not fresh
        # Git's runners, case-sensitive: `git -C dir rebase -ix '…'`, `bisect run`, `submodule foreach`, `filter-branch`.
        git = (r"""(?<![\w.-])git(?:\.exe)?(?:[^\S\n]+(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))[^\S\n]+(?!-)(?:'[^'\n]*'|"[^"\n]*"|[^\s;&|()'"]+)|"""
               r"""[^\S\n]+-[^\s;&|()<>]*)*[^\S\n]+(?:rebase(?:[^\S\n]+(?!rebase\s)[^\s;&|()<>]+)*?[^\S\n]+(?:-[a-zA-Z]*x|--exec)(?![^\s=])|bisect[^\S\n]+run|"""
               r"""submodule(?:[^\S\n]+-[^\s;&|()<>]*)*[^\S\n]+foreach|filter-branch)(?![\w.-])""")
        searcher = r'(?:rg|[efz]?grep|ast-grep|ag|ack|fd|fdfind|bat|batcat)'
        tool = rf'(?:python[\d.]*|pythonw|py|pip[\d.]*|pytest|uvx?|node|npx|npm|pnpm|yarn|bunx?|deno|tsx|tsc|vitest|jest|ruby|perl|php|java|go|cargo|git|gh{"|" + searcher if fresh else ""})'
        # A line after a \ in Git Bash or ` in PowerShell goes on, so no command starts there (`rg -t \` then `sh`), but after \\
        # or `` one does.
        types = lambda found: re.sub(r'(?<!\\)((?:\\\\)*)\\\n|`\r?\n', lambda line: line[0][:-1].replace('\r', ' ') + ' ', re.sub(
            rf"""((?:^|\s)(?:-[{"e" if fresh else ""}gltTs]|--(?:ext(?:ension)?|i?glob|include|exclude|lang(?:uage)?|shell|syntax|type(?:-not)?))(?:=|(?:[^\S\n]|\\\n|`\r?\n)+))"""
            r"""(?!-)[^\s;&|()<>]+""", lambda part: part[1].ljust(len(part[0])), found[0]))
        if powershell:
            # Only treat a quoted, absolute .exe path as a known tool. Check the raw command if it names the file again
            # or names more than 20 tools. A file type in a search like `rg -t sh` is not a shell.
            tools = []
            plain_text = re.sub(rf"""((?:^|[;|&({{}}=\n])[^\S\n]*)&[^\S\n]*(["'])[a-z]:[\\/](?:[\w .\\/-]*[\w-][\\/])?({tool})\.exe\2(?=[\s;|&(){{}}]|$)""",
                                lambda found: tools.append(found[3].lower()) or found[1] + found[3].lower(), text, flags=re.I | re.M | re.A)
            plain_text = re.sub(rf"""(?:^|[;|&({{}}\n])[^\S\n]*(?:{searcher}|git[^\S\n]+grep)(?:\.exe)?(?![^\s;|&(){{}}])(?:`(?:\r?\n|[\s\S])|[^;|&(){{}}\n`])*""", types, plain_text, flags=re.I | re.M)
            raw = raw or len(set(tools)) > 20 or any(len(re.findall(rf'(?<![\w-]){re.escape(name)}(?:\.\w+)?(?![\w.\\/-])', command, re.I | re.A)) > tools.count(name)
                                                     for name in set(tools)) or re.search(
                r"""(?<![\w.-])(?:iex|invoke-(?:expression|command|item)|icm|ii|saps|sajb|start-(?:process|job)|cmd|powershell|pwsh|wsl|"""
                r"""(?:ba|da|k|z|fi|tc|c|a)?sh|ssh|[cw]script|scriptblock|gsudo|diskpart)(?:\.exe)?(?![\w.\\/-])|"""
                r"""(?<![\w.-])(?:room-cli|cloudroom)(?:\.exe)?(?:\s+[\w-]+)?\s+(?:run|exec)(?![\w.-])|\.(?:run|exec|invoke\w*)\s*\(|"""
                r"""(?:^|[;|&({}=\n])[^\S\n]*(?:[&.][^\S\n]*[$'"]|(?:[&.][^\S\n]+)?[^\s;|&(){}='"]*[\\/]|(?:\.[^\S\n]+)?start(?![\w.\\/-]))""", plain_text, re.I | re.M | re.A) or re.search(git, plain_text, re.M | re.A)
        else:
            # checkCommand's words that run text as shell code and commands run by path, with the same exceptions.
            word, path = r"""(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|()'"]+)""", r"""(?:[^\s;&|()'"]*/)?"""
            wrapper = r'(?:sudo|doas|command|builtin|exec|env|nohup|setpriv|time|nice|timeout|stdbuf|ionice|xargs|watch|then|do|else)'
            shells = (r'(?:(?:ba|da|k|z|fi|tc|c|a|mk)?sh|ssh|su|eval|trap|watch|xargs|parallel|flock|runuser|busybox|tmux|screen|cmd|powershell|'
                      r'pwsh|wsl|iex|invoke-expression|invoke-command|diskpart|case)')
            value = rf"""[^\S\n]+(?![-\d]|\w+=|{path}(?:{wrapper}|(?:ba|da|k|z)?sh|room-cli|cloudroom)(?=\s)){word}"""
            prefix = (rf"""(?:\w+={word}?[^\S\n]+|{path}{wrapper}(?:[^\S\n]+(?:-(?![vV](?:\s|$))[^\s;&|()'"]*(?:{value})?|\d[\w.]*))*[^\S\n]+|"""
                      r'(?:if|elif|while|until|!|\{)[^\S\n]+)')
            looks = lambda string: re.sub(r"""(?:^|[;&|()\n])[^\S\n]*(?:(?:if|elif|while|until|!)[^\S\n]+)*(?:test|\[\[?)(?:[^\S\n]+!)?[^\S\n]+-[a-zA-Z]+[^\S\n]+"""
                                          r"""(?:"[^"()\n]*"|'[^'\n]*'|[^\s;&|()<>'"]+)""", lambda found: ' ' * len(found[0]), string, flags=re.M | re.A)
            named, sourced = (looks(text), looks(re.sub(r"""["'\\]""", '', command))) if fresh else (text, command)
            # A search tool's file type is no shell, also on the line after a \ (`rg -t \` then `sh`), but after \\ one starts.
            # A quoted path crosses no ; & | ( ) < >, as in checkCommand.
            typed = lambda string: re.sub(rf"""(?:^|[;&|()\n])[^\S\n]*{prefix}*(?:{path if fresh else ""}{searcher}|git(?:[^\S\n]+-[^\s;&|()<>]*)*[^\S\n]+grep)"""
                                          rf"""(?:\.exe)?(?![^\s;&|()<>])(?:\\\\|{"" if fresh else "(?!)"}\\\n|[^;&|()\n])*""", types, string, flags=re.M)
            tools = [(found[1] or '').lower() if found[2] is None else '\0' + re.sub(r'(?<=.)\.[^.]*$', '', found[2]) for found in re.finditer(
                rf"""(?:^|[;&|()\n])[^\S\n]*{prefix}*(?:(?:"[^"\n;&|()<>]*|'[^'\n;&|()<>]*|(?!\w+=)[^\s;&|()<>'"]*)[^\s"'./\\][/\\]({tool})(?:\.exe)?["']?(?=[\s;&|()<>]|$)|"""
                rf"""{"" if fresh else "(?!)"}(?:source|\.)[^\S\n]+["']?(?![\w./-]*\b(?:dev|proc)/)(?:[\w./-]*/)?([\w.-]+)["']?(?=[\s;&|()<>]|$)|"""
                rf"""["']?(?:\$|(?!\w+=)[^\s;&|()<>'"]*[/\\]|(?:source|\.|{shells})["']?(?![\w./-])))""", typed(text), re.M | re.I | re.A)]
            raw = raw or re.search(rf"""{git}|(?:^|[;&|()\n])[^\S\n]*{prefix}*{path}script(?:[^\S\n]+(?!script\s)[^\s;&|()<>]+)*?[^\S\n]+(?:-[a-zA-Z]*c|--command)"""
                                   r"""(?![^\s=])""", code, re.M | re.A)
            code = typed(code)
            raw = raw or heredocs or substitution or re.search(rf"""(?:^|[^\w.{"*?" if fresh else ""}-]){shells}(?:\.exe)?(?![\w./-])|(?:sudo|doas)\s+-[a-zA-Z]*[is](?![\w-])|"""
                                               r"""(?:room-cli|cloudroom)(?:\s+[\w-]+)?\s+(?:run|exec)(?![\w.-])|\$\{?(?:SHELL|BASH)(?!\w)""", code, re.I | re.A) or len({name for name in tools if name[:1] == '\0'}) > 20 or any(
                not name or len(re.findall(rf'(?<![\w-]){re.escape(name[1:])}(?![\w-])', sourced, re.I | re.A) if name[0] == '\0' else
                                re.findall(rf"""(?:[/\\]|>[^\S\n]*["']?){re.escape(name)}(?:\.\w+)?(?![\w./\\-])""", named, re.I | re.A)) > tools.count(name)
                for name in set(tools))
        text = command if raw else text
        wipe = windows_wipe(text, powershell, True)
        return wipe if wipe and (text == command or windows_wipe(command, powershell, True)) else None
    kept = lambda found: found[1].strip() or ('_' if found[1] == ' ' else ' ')
    if powershell:
        text = re.sub(r'`(\r?\n|["\'$` ])', kept, command)
    else:
        text = re.sub(r"""(?<!\S)#[^\n]*|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]""",
                      lambda part: '' if part[0][0] == '#' else part[0] if part[0][0] == "'" else re.sub(r'\\(["\'$`\\ ])', kept, part[0]),
                      re.sub(r'(?<!\\)\\(?:\r?\n|\Z)', ' ', command))
    misquoted = re.search(r"""(?:^|[\s"'])\\+\"""", text)
    text = re.sub(r"""(^|[\s"'])\\+\"""", r'\1\\ ', text)
    text = re.sub(r'\{[^{}\s]*,[^{}\s]*\}', '_', re.sub(r'\$\{([^{}\s]*)\}', r'$\1', text))
    # Also through a batch file or ssh to Windows. A script's variable named cmd is no call, as in checkWindowsCommand.
    via_cmd = re.search(r"""\bcmd\.(?:exe|com)\b|\bcmd(?=[\s;&|<>()'"`]|\Z)(?![^\S\n]*\+?=(?!=)[^\S\n]*[^-/\s])(?!(?<=\w\(cmd)\))|\bssh\b|comspec|\.bat\b""",
                        command, re.I | re.A)
    groups = []

    def group(found):
        groups.append(found[1])
        words = [word for word in found[1].split() if not re.fullmatch(r'-\w+', word, re.A)]
        if len(words) == 2 and words[0].lower() in ('split-path', 'resolve-path', 'get-item', 'cygpath', 'dirname', 'realpath'):
            words = words[1:]
        return words[0] if len(words) == 1 else '_' if words else ''

    for _ in range(10):
        text = re.sub(r"""(["'])(?=[a-z]:|[\\/~$%])(?:(?!\1)[^()\r\n])*\1""", lambda path: re.sub(r'\s', '_', path[0]), text, flags=re.I)
        text = re.sub(r'\$?\(([^()]*)\)', group, text)
    for statement in re.split(r'[;&|{}\r\n]+', '\n'.join([text, *groups])):
        words = [word for word in re.split(r'[\s,<>()]+', re.sub(r"""["']""", '', statement)) if word]
        for at, word in enumerate(words):
            before = words[at - 1] if at else ''
            name = re.sub(r'\.(?:exe|com)$', '', re.split(r'[\\/]', word)[-1].lower())
            if name in ('rm', 'rmdir', 'rd', 'del', 'erase', 'ri', 'remove-item'):
                args = words[at + 1:]
                if any(re.match(r'-(?:inc|fil|wh)', arg, re.I) for arg in args):
                    break
                if name == 'rm' and args and args[-1] == '\\':
                    args.pop()
                # `rd = lambda p: …` in a script sets a variable (#302): Git Bash and PowerShell pass = on as a word, so with no
                # flag (-r, /s; none starts with a digit, so not -1) a lone p: or / after the next word is code. cmd reads = like
                # a space, so not when it may run.
                if args[:1] == ['='] and not any(re.match(r'[-/](?!-?(?:$|\d))', arg) for arg in args) and not via_cmd:
                    args = args[:2] + [arg for arg in args[2:] if not re.fullmatch(r'[a-z]:|[\\/]', arg, re.I)]
                for arg in args:
                    path = re.sub(r'^-\w+:', '', arg, flags=re.A)
                    if name == 'rm':
                        path = re.sub(r'^/(?:cygdrive/|mnt/)?([a-z])(?=/|$)', r'\1:', path, flags=re.I)
                    path = path.replace('/', '\\')
                    if re.fullmatch(r'(?:\\\\[?.]\\)?(?:(?:[a-z]:|~|\$+(?:env:)?(?:home|userprofile|homedrive|homepath|systemdrive)|'
                                    r'%(?:userprofile|homedrive|homepath|systemdrive)%)+|(?=\\))(?:\\+users(?:\\+[^\\]+)?)?[\\.*]*', path, re.I):
                        return WINDOWS_MISQUOTED if misquoted and not path.strip('\\') else WINDOWS_WIPE.format('delete a whole drive or home folder')
            elif (any(re.fullmatch(r'[a-z]:[\\/]*', arg, re.I) for arg in words[at + 1:]) if name == 'format' else
                  name in ('format-volume', 'clear-disk', 'remove-partition') or name == 'diskpart' and re.search(r'\bclean\b', command, re.I | re.A)):
                return WINDOWS_WIPE.format('erase or format a disk')
            elif (re.fullmatch(r'cmd|powershell|pwsh|(?:ba|da|z)?sh|wsl|sudo|gsudo|winpty|env|command|builtin|exec|nohup|time|nice|timeout|xargs|'
                               r'start|start-process|saps|call|invoke-expression|iex|invoke-command|icm|if|not|exist|then|do|else|return', name) or
                  re.match(r'[-$@!=[]|/{1,2}\w+(?::\w*)?$|\d+$|\w+=', word, re.A) or before.lower() == 'exist' or
                  re.match(r'-(?!-?$|[a-z]{0,2}c$|com)', before, re.I)):
                continue
            break
    return None


WINDOWS_WIPE = ('Cloudroom did not run this command, because it would {}. Do not retry it or work around this. Explain it to the user, '
                'who can do it by hand.')
WINDOWS_MISQUOTED = ('Cloudroom did not run this command, because it would delete the whole drive, not your folder. PowerShell ends a string at \\", '
                     "so the delete gets a lone \\, the root of the drive. Use rm -rf 'FOLDER' in Git Bash instead.")


STAGED_CHANGED = 'The staged copy on the Mac changed after it was checked, so nothing was copied. Try again.'
STAGED_UNCHECKED = ("This sandbox's room-cli is too old to send the SHA-256 that Ask first needs for a copy over 16 MiB, so "
                    'nothing was copied. Push 16 MiB or less at a time, or try again after this sandbox next wakes, which updates it.')
STAGED_MAX = 2048 * 1024 * 1024  # Core's biggest copy (transfer.rs MAX), in at most 256 pieces.


def staged_archive(staged, sent, folder):
    """A staged push's archive, which the helper reads itself, never its unpack: read-only commands from any sandbox may
    write in /tmp/cloudroom.*, even after the pushing sandbox checked its pieces there. Pieces 00000, 00001, ... are read
    in order, at most 2,048 of them and 2 GiB in all, each a regular file with no other link and never through a symlink,
    into an unnamed file in `folder`, Cloudroom's folder, which read-only commands can neither read nor write. Their
    SHA-256 must be `sent`, the job's input in hex, which room-cli sends for a staged push. An older room-cli sends none:
    its push runs unchecked only at Full, where any sandbox may change the Mac anyway (refusal). Same as jobs.rs's
    staged_archive. Raises PermissionError."""
    try:
        sent = bytes.fromhex(sent or '')
        staged_dir = (bash_tmp(staged) if WINDOWS else staged) or ''
        if not staged_dir:
            raise OSError
        if WINDOWS:
            archive = tempfile.TemporaryFile(dir=folder)
        else:
            path = os.path.join(folder, f'.staged.{uuid.uuid4().hex}')
            archive = open(os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600), 'w+b')
    except (OSError, ValueError):
        raise PermissionError(STAGED_CHANGED) from None
    try:
        if not WINDOWS:
            os.unlink(path)
        real_staged = os.path.realpath(staged_dir) if WINDOWS else None
        digest, size = hashlib.sha256(), 0
        for index in range(2048):
            piece_path = os.path.join(staged_dir, f'{index:05}')
            try:
                if WINDOWS and os.path.islink(piece_path):
                    raise OSError
                fd = os.open(piece_path, os.O_RDONLY | NOFOLLOW | getattr(os, 'O_NONBLOCK', 0))
            except FileNotFoundError:
                if index:
                    break
                raise
            with open(fd, 'rb') as piece:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise OSError
                if WINDOWS and os.path.normcase(os.path.dirname(os.path.realpath(piece_path))) != os.path.normcase(real_staged):
                    raise OSError
                while chunk := piece.read(min(1024 * 1024, STAGED_MAX + 1 - size)):
                    size += len(chunk)
                    digest.update(chunk)
                    archive.write(chunk)
            if size > STAGED_MAX:
                raise OSError
        if sent and digest.hexdigest().encode() != sent:
            raise OSError
        archive.seek(0)
        return archive
    except OSError:
        archive.close()
        raise PermissionError(STAGED_CHANGED) from None


NO_MAC_SCOPE = ("Mac access is turned off for this Cloud loop. Do not retry. "
                'If the loop needs the Mac, turn on Mac access in its loop settings (or `room-cli loop update ID --allow-mac`). That applies from its next run.')
LIMITED_SCOPE = ("This sandbox has only the API keys picked for its Cloud loop, so it can't use the Mac. Do not retry. "
                 'If the loop needs the Mac, turn on Mac access in its loop settings (or `room-cli loop update ID --allow-mac`). That applies from its next run.')
# Why the website's check on a sandbox failed (MacJobs.limited), as its agent reads it: no answer in time, a refused sign-in,
# no such sandbox, or anything else. Never the API keys, never only "try again" (#5682). As jobs.rs's.
CHECK_SLOW = "Cloudroom did not confirm access in time. The command did not run. Try again once. If it still fails, ask the user to check the computer's internet connection, VPN or proxy."
CHECK_SIGNED_OUT = "Cloudroom could not verify the sign-in on this computer. The command did not run. Ask the user to sign in again before retrying."
CHECK_UNKNOWN = "Cloudroom has no sandbox for this thread on the signed-in account. The command did not run. Ask the user to check which account is signed in on this computer."
CHECK_FAILED = "Cloudroom could not confirm access for this sandbox. The command did not run. If this keeps happening, ask the user to restart Cloudroom on their computer."
# `mac status` asks the website again about a failed check at most this often per sandbox, in seconds, and waits for it at
# most RECHECK_WAIT, well within Core's 10 s for an answer (#5682). As jobs.rs's.
RECHECK, RECHECK_WAIT = 10, 6
# How many seconds after asking the website's answer on a sandbox stands (MacJobs.limited): a teammate typing in the
# thread takes its Mac access away mid-wake, and the website waits as long before it delivers their first message
# (`MAC_KEEP_MS` in web/lib/thread-metadata.ts). Change them together.
SCOPE_KEEP = 5
# A loop's denial stands less: the user's chat card can lift it mid-wake, and Core tries again 2.2 s after it
# (core/src/mac/mod.rs).
NO_MAC_CACHE = 2


def standing(asked, keep):
    """Whether an answer asked at `asked` (time.monotonic(), time.time()) still stands `keep` s on, by both clocks: the wall
    clock goes on while the Mac sleeps, and time.monotonic() never goes back."""
    return time.monotonic() - asked[0] < keep and 0 <= time.time() - asked[1] < keep


def sandbox_scope(answer):
    """Why the website's row keeps a sandbox off the Mac, or '' (MacJobs.limited). A named Cloud environment
    (non-null `environment`, ADR 20261201-163000) never uses the Mac. Otherwise `allow_mac` (when the website sends it)
    decides independently of `secrets`; older websites without `allow_mac` fall back to `secrets is None` (ADR 0342)."""
    if answer.get('found') is False:
        raise ValueError(CHECK_UNKNOWN)
    secrets, environment = answer['secrets'], answer['environment']
    has_allow_mac = 'allow_mac' in answer
    allow_mac = answer.get('allow_mac')
    if answer.get('found') is not True or secrets is not None and not isinstance(secrets, list) \
            or environment is not None and not (isinstance(environment, str) and environment) \
            or has_allow_mac and not isinstance(allow_mac, bool):
        raise ValueError('Unconfirmed sandbox scope')
    if environment is not None:
        return ("This thread runs in a named Cloud environment, which keeps its logins and API keys apart from the Mac's, so "
                "it can't use the Mac. Do not retry. If the work needs the Mac, the user can run it in a Local thread or in a "
                'Cloud thread in the Default environment.')
    if has_allow_mac:
        return '' if allow_mac else NO_MAC_SCOPE
    if secrets is not None:
        return LIMITED_SCOPE
    return ''


class MacJobs:
    """Mac access (ADR 0113, levels in ADR 0186): run commands from the user's cloud agents as this user, only while enabled."""
    def __init__(self, folder):
        self.folder, self.running, self.lock, self.starting = folder, {}, threading.Condition(), 0
        # How many jobs taken from the streams are not finished, by ID (two sandboxes' Cores can use the same one), and which
        # of those IDs the agent stopped before they started; execute skips those. A stop for any other job is dropped,
        # so a sandbox's Core can't fill this.
        self.taken, self.cancelled = {}, set()
        # Ask first: one dialog at a time. "Allow for this sandbox" trusts every agent on that sandbox's core (jobs carry no
        # thread), until the helper restarts or the access level changes.
        self.asking, self.trusted, self.level = threading.Lock(), set(), None
        # Why each sandbox core may not use the Mac (sandbox_scope), or '', asked again after SCOPE_KEEP s (NO_MAC_CACHE s for
        # a loop's denial, limited), one question at a time per sandbox (`checking`): a slow check never holds up another
        # sandbox's (#5682). The helper restarts with every app launch, so this stays small. `unconfirmed`: why each sandbox's
        # last check failed, and when the website was last asked, until one passes, so its pongs tell `mac status` (#5682).
        # It and `checking` drop a sandbox once it leaves the awake list (serve). `rechecking`: sandboxes whose `mac status`
        # re-check still runs (pong), one at a time, so no command queues behind several.
        self.lists, self.checking, self.unconfirmed, self.rechecking = {}, {}, {}, set()
        # Read-only commands carry this helper's mark, this run's (`boot`), and their own (read_only). `sandboxes` maps
        # each mark to end to the core whose stream keeps it (None: none), the name its processes must allow (marked), and
        # its running shell; end_unwanted ends each until nothing carries it, starting with what earlier runs left.
        # `stopping`: no command starts any more. `contained`: end() was seen to work on this Mac.
        self.mark = label(folder) + '.read-only'
        self.boot = f'{self.mark}.{MAC_BOOT[:16]}'  # Marks stay short, well below Mach's 128-byte names.
        self.sandboxes = {} if WINDOWS else {self.mark: (None, self.boot, None)}
        self.wanted, self.stopping, self.contained, self.contained_for = set(), False, False, None

    def enabled(self):
        try:
            config = private_json(self.folder / 'config.json')
            # An old job stream may outlive a failed stop during an account switch (#109).
            if config.get('connectionFile') and (private_json(config['connectionFile']).get('account') or {}).get('id') != config['binding'][1]:
                return None
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return None  # Anything unreadable counts as off.
        # Off or a lower level counts from the next job, before setup applies it (#109). Raising waits for setup.
        saved = saved_level(config)
        if saved and MAC_LEVELS.index(saved) < MAC_LEVELS.index(mac_level(config)):
            config['macAccess'] = saved
        return config if mac_level(config) != 'off' and not config.get('revoked') else None

    def approve(self, core, job):
        # The five minutes include time behind other sandboxes' popups (#360).
        started = time.monotonic()
        if not self.asking.acquire(timeout=300):
            return False
        try:
            seconds = 300 - int(time.monotonic() - started)
            with self.lock:
                if seconds <= 0 or job['id'] in self.cancelled:
                    return False
            if core.key in self.trusted:
                return True
            # Show what will run, including a script sent as input. Hidden parts still run: warn above them, where
            # padding cannot push the warning out of view. The command comes first, and the folder after it on one
            # line, so a folder name cannot pose as the command. A push shows only where its one item lands, because
            # the command built here places nothing else (#222). Return always denies.
            device_word = 'computer' if WINDOWS else 'Mac'
            if job.get('copy'):
                (place, inside), home = job['place'], os.path.realpath(Path.home())
                lands, cut = visible('~' + place[len(home):] if place.startswith(home + os.sep) or place.startswith(home + '/') else place, 300, 1)
                note = ('It replaces a file with the same name there, and merges into a folder with the same name.' if inside else
                        'It gets this new name.')
                text = f"A cloud agent wants to copy a file or folder to your {device_word}.\n\nCopy to: {lands}{'…' if cut else ''}\n\nOnly this one item is copied. {note}"
                return self.ask(core, job, text, seconds)
            command, hidden = visible(job['command'].rstrip(), 600, 10)
            warnings = f"Warning: {hidden:,} more characters of this command are not shown, and will also run.\n\n" if hidden else ''
            # The folder is the real path the command runs in (refusal resolves it), so `.`, `..` and links can't hide it.
            cwd, home = job.get('cwd') or '~', os.path.realpath(Path.home())
            folder, cut = visible('~' + cwd[len(home):] if cwd == home or cwd.startswith(home + os.sep) or cwd.startswith(home + '/') else cwd, 200, 1)
            if cut:
                warnings += f"Warning: {cut:,} more characters of the folder are not shown.\n\n"
            if (any(word in job['command'] for word in ('/tmp', '/var/folders', 'TMPDIR', '%TEMP%', '$TEMP', '$TMP')) or
                    in_temp(cwd)):
                warnings += 'Warning: the command uses files in a temp folder. Cloud agents can change those without asking, and they are not shown.\n\n'
            text = f"Command:\n{block(command)}\n\nFolder: {folder}{'…' if cut else ''}"
            if job.get('stdin'):
                try:
                    data = bytes.fromhex(job['stdin']).decode().rstrip()
                    if '\0' in data:
                        raise ValueError('binary input')
                    script, hidden = visible(data, 1000, 20)
                    count = data.count('\n') + 1
                    text += f"\n\nInput ({count:,} line{'s' if count != 1 else ''}{', all shown' if not hidden else ''}):\n{block(script)}"
                    if hidden:
                        warnings += f"Warning: {hidden:,} more characters of its input are not shown, and will also run.\n\n"
                except ValueError:  # Not text, such as an archive.
                    warnings += (f"Warning: the command also reads {len(job['stdin']) // 2:,} bytes of input that cannot be shown, such as an archive. "
                                 'What it changes can depend on that input.\n\n')
            return self.ask(core, job, f"A cloud agent wants to change your {device_word}.\n\n{warnings}{text}", seconds)
        finally:
            self.asking.release()

    def ask(self, core, job, text, seconds):
        """Shows the Ask first popup; call it holding `asking`. Allow and "Allow for this sandbox" approve."""
        if WINDOWS:
            ps = str(Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32' / 'WindowsPowerShell' / 'v1.0' / 'powershell.exe')
            process = subprocess.Popen([ps, '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-STA', '-Command', WINDOWS_ASK % (seconds * 1000)],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW)
            with self.lock:
                self.running[job['id']] = process
            answer = process.communicate(input=text.encode('utf-8'))[0].decode('utf-8', 'replace').strip()
        else:
            process = subprocess.Popen(['/usr/bin/osascript', '-e', ASK, text, str(seconds)], stdout=subprocess.PIPE,
                                       stderr=subprocess.DEVNULL, text=True, start_new_session=True)
            with self.lock:
                self.running[job['id']] = process
            answer = process.communicate()[0].strip()
        with self.lock:
            self.running.pop(job['id'], None)
        if answer == 'Allow for this sandbox':
            self.trusted.add(core.key)
        return answer in ('Allow', 'Allow for this sandbox')

    def track(self, level):
        """Any access level change, even Off and back, ends "Allow for this sandbox"."""
        if level != self.level:
            self.trusted, self.level = set(), level

    def limited(self, core):
        """Why this sandbox may not use the Mac at all, or None (sandbox_scope). The website's row decides, never the
        sandbox, whose agent has root. A yes stands SCOPE_KEEP s from when it was asked, also one that came late, so a lost
        signal never keeps it. A loop's denial stands NO_MAC_CACHE s, and a moved `woke` asks again at once. A failed
        check refuses and asks again next job."""
        if not core.sandbox:
            return None
        def woke_mtime():
            try:
                return (self.folder / 'woke').stat().st_mtime
            except OSError:
                return None
        def cached():
            entry = self.lists.get(core.key)
            if entry is None:
                return None
            value, asked, woke = entry
            if woke_mtime() != woke or not standing(asked, NO_MAC_CACHE if value in (NO_MAC_SCOPE, LIMITED_SCOPE) else SCOPE_KEEP):
                return None
            return value
        def sign_in():
            with contextlib.suppress(OSError, ValueError, KeyError, TypeError, AttributeError):
                saved = private_json(core.config['connectionFile'])
                if saved['account']['id'] == core.connection['account']['id']:
                    return saved
            return {}
        refreshed = False
        for attempt in range(3):
            limited = cached()  # A known answer needs no lock, so one sandbox's check never holds up another's.
            if limited is None:
                with self.checking.setdefault(core.key, threading.Lock()):
                    limited, began, answer = cached(), time.monotonic(), None
                    try:
                        if limited is None:
                            woke, asked = woke_mtime(), (time.monotonic(), time.time())
                            connection = sign_in()
                            account, token = (connection.get('account') or {}).get('id'), connection.get('sandboxToken')
                            if not token:
                                raise ValueError(CHECK_SIGNED_OUT)
                            uuid.UUID(account)
                            if not core.thread:
                                raise ValueError('No thread to check')
                            credential = base64.b64encode((account + ':' + token).encode()).decode()
                            answer = control(website(core.config, connection) + '/api/desktop/sandboxes', {'action': 'secrets', 'thread': core.thread},
                                             'POST', {'Authorization': 'Basic ' + credential})
                            value = sandbox_scope(answer)
                            self.lists[core.key] = (value, asked, woke)
                            # A refusal counts however late it came. A yes that came too late, or while `woke` moved, may be
                            # older than a change.
                            limited = value or cached()
                            if limited is None:
                                raise TimeoutError('Sandbox scope answer too old')
                            self.unconfirmed.pop(core.key, None)
                    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
                        # A changed proxy fails each try that gets no answer, so the next one rereads it, as Rust's gets a new
                        # connection (#5682).
                        if isinstance(error, OSError) and answer is None and NET['at'] < began:
                            with contextlib.suppress(OSError, ValueError):
                                network()
                        code = error.code if isinstance(error, ControlError) else None
                        # Retry a refused sign-in once if the app renewed this account's token during the check.
                        if code in (401, 403) and not refreshed and attempt < 2:
                            new = sign_in().get('sandboxToken')
                            if new and new != token:
                                refreshed = True
                                continue
                        why = (CHECK_SLOW if isinstance(error, OSError) or code in (408, 429) or (code or 0) >= 500 else
                               CHECK_SIGNED_OUT if code in (401, 403) or str(error) == CHECK_SIGNED_OUT else
                               CHECK_UNKNOWN if str(error) == CHECK_UNKNOWN else CHECK_FAILED)
                        # A network blip or website hiccup is asked again twice, without the lock (#2059), and so is a yes
                        # that came too late. Any other answer decides at once.
                        if attempt == 2 or why != CHECK_SLOW:
                            self.unconfirmed[core.key] = [why, time.monotonic()]
                            return why
            if limited is not None:
                break
            time.sleep(1)
        return limited or None

    def closed(self, core):
        """The access level, and why this sandbox may not use the Mac at all now (Off, a key list or a named Cloud
        environment), or None."""
        def current():
            level = mac_level(self.enabled() or {})
            self.track(level)
            return level
        if current() == 'off':
            return 'off', 'Mac access is off.'
        limited = self.limited(core)
        level = current()  # The key check can wait on the website, so the level picked meanwhile decides (#2059).
        return level, 'Mac access is off.' if level == 'off' else limited

    def refusal(self, core, job):
        """Why this job may not run as asked, or None. Everything else that is not full access runs read-only."""
        job.pop('approved_folder', None)  # Only Ask first's own check below approves a folder, never the job itself.
        level, closed = self.closed(core)
        if closed:
            return closed
        # Windows, below Full: the helper runs in the user's own sign-in, so opening a place an agent names on another
        # computer makes Windows sign in there as the user, before any pop-up. A network or device path is refused by its
        # text, and Read-only, which refuses every push, refuses one before it looks at its place. A drive letter, one the
        # user mapped to a share included, still resolves here, so the pop-up names the real place.
        if WINDOWS and level != 'full':
            copy = job.get('copy')
            if copy is not None and level == 'read-only':
                return MAC_READ_ONLY
            place = job.get('cwd') if copy is None else copy.get('to') if isinstance(copy, dict) else None
            if isinstance(place, str) and native(place).startswith('//'):
                return WINDOWS_NETWORK_PLACE
        # After Off and the sandbox's scope, so a sandbox without Mac access can't learn which Mac folders exist from a push.
        unusable = as_copy(job, level == 'full')
        if unusable:
            return unusable
        # Windows: never run or ask at any level (#5435). A push runs only the helper's own command. The user-computer skill
        # sends PowerShell as input, so a shell's input is checked too.
        if WINDOWS and job.get('copy') is None:
            wipe, sent = windows_wipe(job['command']), job.get('stdin') or ''
            shell = re.search(r'\b(?:(powershell|pwsh)|bash|sh|cmd)\b', job['command'], re.I)
            if not wipe and shell and 0 < len(sent) <= 2 * MAC_PART:
                with contextlib.suppress(ValueError):
                    wipe = windows_wipe(bytes.fromhex(sent).decode(errors='replace'), bool(shell[1]))
            if wipe:
                return wipe
        sandbox_os = sys.platform == 'darwin' or WINDOWS
        if level == 'full' or not job.get('write') and sandbox_os and level in ('read-only', 'ask'):
            return None
        if not sandbox_os:
            return 'Read-only and Ask first computer access need macOS or Windows. The user can switch it to Full in the Cloudroom sidebar.'
        if level == 'read-only':
            return MAC_READ_ONLY
        if level != 'ask':
            return 'The user did not approve this command on their Mac. Do not retry it unless they ask you to.'
        if (job.get('copy') or {}).get('staged') and not job.get('stdin'):
            return STAGED_UNCHECKED  # Its pieces may have changed since its sandbox checked them (staged_archive).
        # Ask first shows, and then runs in, the same real folder: never the agent's text, whose `..` or links could point
        # elsewhere, such as a temp folder it filled.
        try:
            job['cwd'], job['approved_folder'] = real_folder(str(Path.home() / os.path.expanduser(native(job.get('cwd') or '~'))))
        except OSError as error:
            return str(error)
        if core.key not in self.wanted:
            return MAC_UNWANTED
        if self.approve(core, job):
            # The user may have lowered Mac access while the popup was open.
            return None if mac_level(self.enabled() or {}) in ('ask', 'full') else 'Mac access was lowered, so this command did not run.'
        return 'The user did not approve this command on their Mac. Do not retry it unless they ask you to.'

    def serve(self):
        """One job stream per reachable core: the VM's, and each awake sandbox's while it stays awake."""
        streams, swept = {}, None
        while True:
            with contextlib.suppress(OSError, ValueError, KeyError, TypeError):
                config = self.enabled()
                self.track(mac_level(config or {}))
                # Windows never empties its temp folder, so copies a dropped `room-cli` left there go after a day, checked hourly.
                if WINDOWS and config and (swept is None or time.monotonic() - swept > 3600):
                    swept = time.monotonic()
                    threading.Thread(target=sweep_windows_copies, daemon=True).start()
                listed = {core.key: core for core in cores(config)} if config else {}
                self.wanted = set(listed)
                for state in (self.checking, self.unconfirmed):
                    for key in list(state):  # A copy: checks may add to it meanwhile.
                        if key not in self.wanted:
                            state.pop(key, None)
                for key, core in listed.items():
                    if key not in streams or not streams[key].is_alive():
                        streams[key] = threading.Thread(target=self.follow, args=(core, config['device'], config.get('computer')), daemon=True)
                        streams[key].start()
            with contextlib.suppress(OSError, ValueError, KeyError, TypeError):
                self.end_unwanted()  # Also when the list failed: it ends only what no listed stream keeps.
            with NUDGE:
                NUDGE.wait(5)

    def end_unwanted(self):
        """Ends each read-only command whose core's stream ended (Mac access Off, sign-out, or a sandbox no longer awake),
        and what earlier runs or a failed end() left, until nothing carries its mark."""
        if WINDOWS:
            with self.lock:
                unwanted = []
                for mark, (key, _allowed, shell) in list(self.sandboxes.items()):
                    if key not in self.wanted:
                        self.sandboxes.pop(mark, None)
                        handle = getattr(shell, 'job', None)
                        if handle:
                            shell.job = None
                        unwanted.append((shell, handle))
            for shell, handle in unwanted:
                with contextlib.suppress(OSError):
                    if handle:
                        windows_stop(handle, True)
                    elif shell:
                        shell.kill()
            return
        with self.lock:
            unwanted = [(mark, allowed, shell) for mark, (key, allowed, shell) in self.sandboxes.items() if key not in self.wanted]
        for mark, allowed, shell in unwanted:
            if shell:
                shell.kill()  # Its sandbox may not be set up yet. Popen never signals a process it has already reaped.
            if end(mark, allowed):
                with self.lock:
                    self.sandboxes.pop(mark, None)
            else:
                self.contained = False  # The next read-only command checks again first (containable).

    def containable(self, data=None):
        """Whether read-only containment works on this computer. On macOS verifies sandbox-exec + marked(); on Windows
        verifies Low-Integrity Restricted Token + NO_READ_UP credential protection + Job Object cleanup."""
        if WINDOWS:  # A desktop profile made since the last check (another channel, a Dev build) needs one too.
            data = data or self.folder.parent
            profiles = windows_profile_states(data)
            if not self.contained or self.contained_for != profiles:
                self.contained, self.contained_for = windows_containable(self.folder, data), profiles
            return self.contained
        if not self.contained:
            mark = self.boot + '.check'
            rules = (f'(deny mach-lookup (global-name "{mark}"))', f'(deny mach-lookup)(allow mach-lookup (global-name "{mark}.open"))')
            with contextlib.suppress(OSError):
                ours, apps = tests = [subprocess.Popen(['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)' + rule, '/bin/sleep', '10'],
                                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) for rule in rules]
                try:
                    for _ in range(200):  # Until both sandboxes are set up.
                        if ours.pid in marked(mark) and apps.pid in marked(mark, mark + '.open'):
                            self.contained = apps.pid not in marked(mark)
                            break
                        time.sleep(.01)
                finally:
                    for test in tests:
                        test.kill(); test.wait()
        return self.contained

    def close(self):
        """The helper is stopping: no command starts any more, and none of its read-only commands outlives it."""
        with self.lock:
            self.stopping = True
            self.lock.wait_for(lambda: not self.starting, 5)  # One that is starting ends below too.
        if WINDOWS:
            with self.lock:
                active = []
                for mark, (_, _, shell) in list(self.sandboxes.items()):
                    self.sandboxes.pop(mark, None)
                    handle = getattr(shell, 'job', None)
                    if handle:
                        shell.job = None
                    active.append((shell, handle))
            for shell, handle in active:
                with contextlib.suppress(OSError):
                    if handle:
                        windows_stop(handle, True)
                    elif shell:
                        shell.kill()
            return
        with self.lock:
            shells = [shell for _, _, shell in self.sandboxes.values() if shell]
        for shell in shells:
            shell.kill()  # As in end_unwanted.
        end(self.mark)

    def follow(self, core, device, computer=None):
        delay = 2
        while core.key in self.wanted:
            if dark_wake():
                with NUDGE:
                    NUDGE.wait(5)
                continue
            opened = False
            try:
                request = urllib.request.Request(core.url + '/v1/mac/jobs?device=' + device + '&boot=' + MAC_BOOT + '&fetch=true&name='
                                                 + urllib.parse.quote(computer_name(), safe='') + '&os=' + MAC_OS + '&standby=true&back=true',
                                                 headers={**core.headers, 'Accept': 'text/event-stream'})
                if computer:
                    request.add_header('X-Cloudroom-Picker', computer)
                with NET['opener'].open(request, timeout=45 if WINDOWS else 60) as stream:
                    set_keepalive(stream)
                    opened, delay, event = True, 2, None
                    while raw := stream.readline(MAC_LINE + 1):
                        if len(raw) > MAC_LINE:
                            raise ValueError('Mac job is too large')
                        line = raw.decode().rstrip('\r\n')
                        if line.startswith('event:'):
                            event = line[6:].strip()
                        elif line.startswith('data:') and event in ('job', 'ping', 'pair') and dark_wake():
                            break
                        elif line.startswith('data:') and event == 'job':
                            self.take(core, device, json.loads(line[5:]))
                        elif line.startswith('data:') and event == 'cancel':
                            self.cancel(json.loads(line[5:])['id'])
                        elif line.startswith('data:') and event == 'ping':
                            ping = json.loads(line[5:])
                            self.pong(core, device, ping.get('id') or '', ping.get('jobs'), ping.get('recheck') is True)
                        elif line.startswith('data:') and event == 'pair':
                            raise ControlError(403)
                        elif line.startswith(':') and (not self.enabled() or core.key not in self.wanted or dark_wake()):
                            break
            except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException) as error:
                delay = min(delay * 2, 30)
                # Windows: refresh opener/proxies/DNS after Winsock network changes (e.g. Errno 11001 after sleep).
                if WINDOWS and isinstance(error, OSError) and time.monotonic() - NET['at'] >= NETWORK_SECONDS:
                    with contextlib.suppress(OSError, ValueError):
                        network()
                # A new sandbox or `event: pair` wake asks this Mac to pair before reconnecting.
                if getattr(error, 'code', None) == 403:
                    with contextlib.suppress(OSError, ValueError):
                        core.request('/device', {'device': device, 'public_key': identity(self.folder)})
                        delay = 0 if opened else 1
            if delay:
                with NUDGE:  # Check now wakes this wait.
                    NUDGE.wait(delay)

    def pong(self, core, device, job_id, asked=None, recheck=False):
        """Answers Core's liveness probe without running anything on this Mac. Asked about jobs, it names those it still
        holds, so Core ends a confirmed one whose result will never come (#382). Only then: older Cores refuse the field.
        `mac status` asks to `recheck`: a failed check is asked again first, at most every RECHECK s (#5682)."""
        if not job_id:
            return
        url, body = core.url + '/v1/mac/results/' + urllib.parse.quote(job_id), {'device': device, 'state': 'pong'}
        def check():
            try:
                self.limited(core)
            finally:
                self.rechecking.discard(core.key)
        def send():
            with self.lock:
                held = self.unconfirmed.get(core.key)
                rechecks = recheck and held is not None and time.monotonic() - held[1] >= RECHECK and core.key not in self.rechecking
                if rechecks:
                    held[1] = time.monotonic()  # In place: a check that passed meanwhile stays passed.
                    self.rechecking.add(core.key)
            if rechecks:
                try:
                    running = threading.Thread(target=check, daemon=True)
                    running.start()
                except RuntimeError:  # The check never starts, so its mark ends here.
                    self.rechecking.discard(core.key)
                else:
                    running.join(RECHECK_WAIT)  # A slower one still counts for the next.
            if held := self.unconfirmed.get(core.key):  # Why this sandbox's last command failed its check, for `mac status` (#5682).
                body['stderr'] = held[0].encode().hex()  # Older Cores ignore it.
            if isinstance(asked, list):
                with self.lock:
                    body['jobs'] = [job for job in asked[:64] if isinstance(job, str) and job in self.taken]
            with contextlib.suppress(OSError, ValueError):
                core.fetch(url, body, None, core.headers, 5)
        threading.Thread(target=send, daemon=True).start()

    def take(self, core, device, job):
        """Starts a job from the stream. Until it ends, a stop for it is kept (see cancel)."""
        with self.lock:
            self.taken[job['id']] = self.taken.get(job['id'], 0) + 1
        def run():
            try:
                self.execute(core, device, job)
            finally:
                with self.lock:
                    self.taken[job['id']] -= 1
                    if not self.taken[job['id']]:
                        del self.taken[job['id']]
                        self.cancelled.discard(job['id'])
        threading.Thread(target=run, daemon=True).start()

    def execute(self, core, device, job):
        def post(body, timeout=MAC_POST_SECONDS):
            core.fetch(core.url + '/v1/mac/results/' + urllib.parse.quote(job['id']), {'device': device, **body}, None, core.headers,
                       timeout)
        # Run only once Core confirms it still wants the job. Core gives up on an unconfirmed job after about 10 s and tells
        # the agent it did not run, so running it anyway could change the Mac twice when the agent retries.
        confirmed, deadline = False, time.monotonic() + 30
        while not confirmed and time.monotonic() < deadline:
            try:
                post({'state': 'running'}, 10)
                confirmed = True
            except ControlError as error:
                if error.code in (401, 403, 404, 409):
                    return  # Core already gave up on this job and told the agent it did not run.
                time.sleep(1)
            except (OSError, ValueError):
                time.sleep(1)
        result = {'state': 'done', 'code': 127, 'stdout': '', 'stderr': '', 'truncated': False}
        job.pop('leftovers', None)  # Only as_copy sets it, from the helper's own names: never trust the stream's.
        authorized, staging, login, temp, command_file, archive, process, sandboxed = False, [], '', None, None, None, None, False
        try:
            # Core may have taken a confirmation whose reply was lost, so it still gets this result instead of waiting forever.
            # Off and the sandbox's scope come before the input, so a sandbox that may not use the Mac never makes it download
            # any.
            refused = ('The Mac could not confirm this command with the cloud, so it did not run. Try again.' if not confirmed else
                       self.closed(core)[1])
            authorized = not refused
            # Windows: a push's staged pieces, tracked only once authorized (confirmed, access on, every key in Default), so a
            # refused or stopped authorized push cleans them while an unauthorized sandbox never touches disk.
            staged = (job.get('copy') or {}).get('staged') if authorized and isinstance(job.get('copy'), dict) else None
            staging = [staged] if WINDOWS and isinstance(staged, str) and staged.startswith('/tmp/cloudroom.') and staged[15:].isascii() and staged[15:].isalnum() else []
            if not refused:
                job['stdin'] = mac_stdin(core, device, job)
                refused = ("The Mac could not download this command's input from the cloud, so it did not run. Try again." if job['stdin'] is None else
                           self.refusal(core, job))
            # Approved on Ask first: Core must still want it. The pop-up stays open up to 5 minutes after the first confirmation,
            # and a sandbox that slept or restarted meanwhile would leave nobody to read the result (feedback 0024).
            if not refused and job.get('approved_folder') is not None:
                try:
                    post({'state': 'running'}, 10)
                except (ControlError, OSError, ValueError):
                    refused = MAC_STOPPED
            # Refused commands are checked too, but a script file is read only for a command that will run.
            with contextlib.suppress(OSError, ValueError, KeyError, TypeError):
                review(core, job, mac_level(self.enabled() or {}), not refused)
            data = Path(core.config['connectionFile']).parent
            # A push into /tmp (as_copy) runs read-only even once approved, since agents can swap paths there.
            sandboxed = not refused and (not job.get('write') or job.get('sandbox')) and mac_level(self.enabled() or {}) != 'full'
            if sandboxed and not self.containable(data):
                refused, sandboxed = f"This {'computer' if WINDOWS else 'Mac'} can't make sure a read-only command leaves nothing running, so it did not run.", False
            mark = f'{self.boot}.{uuid.uuid4().hex[:16]}' if sandboxed else None  # Never the job's ID, which a sandbox can pick.
            login = (git_bash() or '') if WINDOWS else pwd.getpwuid(os.getuid()).pw_shell or '/bin/zsh'
            # Shells that can't parse the sh lines below run them through the system shell instead (#3989).
            if not WINDOWS and os.path.basename(login) in ('xonsh', 'nu', 'csh', 'tcsh', 'elvish', 'pwsh'):
                login = '/bin/zsh' if sys.platform == 'darwin' else '/bin/sh'
            if WINDOWS and not login and not refused:
                refused = ("This Windows computer has no Git for Windows, which runs cloud agents' commands there, so the command "
                           'did not run. Ask the user to install it from https://git-scm.com/download/win, then restart Cloudroom.')
            # As in Local threads, Cloudroom's own tools (browser-harness) come first, then the PATH the app read from an
            # interactive login shell, so tools set up in ~/.zshrc are found, all after the user's profile sets PATH. On macOS
            # that lookup always uses /bin/zsh, so other shells keep their own PATH. The shell stays non-interactive: rc files
            # could print into a `mac pull` archive or wait on a prompt (#338).
            tools, saved = shlex.quote(posix(data / 'bin')), core.config.get('shellPath')
            if core.config.get('roomCli'):  # Windows: the app's own room-cli, which no Git Bash PATH has (#958).
                tools += ':' + shlex.quote(posix(core.config['roomCli']))
            if saved and (sys.platform != 'darwin' or login.endswith('/zsh')):
                tools += (' ' if login.endswith('/fish') else ':') + shlex.quote(saved)
            path = f'set -gx PATH {tools} $PATH; ' if login.endswith('/fish') else f'PATH={tools}:"$PATH"; '
            # A nested room-cli reaches the app that owns this helper, not a ROOM_SERVER_URL left in the helper's or the
            # login shell's environment, nor the default port of another app such as a Dev build (#1243, #1290).
            server = core.config.get('serverUrl')
            if server:
                path += (f'set -gx ROOM_SERVER_URL {shlex.quote(server)}; ' if login.endswith('/fish') else
                         f'export ROOM_SERVER_URL={shlex.quote(server)}; ')
            # Export the website-verified thread ID so browser-harness isolates per-thread daemons and lights up the sidebar.
            thread = getattr(core, 'thread', None)
            if thread:
                path += (f'set -gx ROOM_THREAD_ID {shlex.quote(thread)}; ' if login.endswith('/fish') else
                         f'export ROOM_THREAD_ID={shlex.quote(thread)}; ')
            # Tell browser-harness shims this command came from a Cloud thread so setup hints use `room-cli mac`.
            path += ('set -gx ROOM_CLOUD_MAC_RUN 1; ' if login.endswith('/fish') else 'export ROOM_CLOUD_MAC_RUN=1; ')
            # Agents and Core's copy scripts write sh, which fish can't parse (#204), so fish loads its login setup, then
            # hands the unchanged command to sh. Inside fish's '…' only \ and ' are special.
            fish = lambda text: "'" + text.replace('\\', '\\\\').replace("'", "\\'") + "'"
            command = 'exec /bin/sh -c ' + fish(job['command']) if login.endswith('/fish') else job['command']
            # An approved command must start in its folder, whatever the login files did: builtins, so their functions can't
            # pose as cd, and the folder checked once there (#2470). zsh's `command` skips builtins; dash and ksh have no
            # `builtin`, so other shells use `command`.
            approved = job.get('cwd') if job.get('approved_folder') is not None and isinstance(job.get('cwd'), str) else None
            changed = 'The folder changed after it was approved, so this command did not run.'
            if approved and login.endswith('/fish'):
                command = (f'builtin cd {fish(approved)}; and builtin test (builtin pwd -P) = {fish(approved)}; '
                           f'or begin; builtin echo {fish(changed)} >&2; builtin exit 126; end; {command}')
            elif approved and WINDOWS:
                approved_bash = posix(approved)
                command = (f'command cd -- {shlex.quote(approved_bash)} && command test "$(command pwd -P | tr "[:upper:]" "[:lower:]")" = {shlex.quote(approved_bash.lower())} '
                           f'|| {{ command echo {shlex.quote(changed)} >&2; command exit 126; }}; {command}')
            elif approved:
                b = 'builtin' if login.endswith('/zsh') else 'command'
                command = (f'{b} cd -- {shlex.quote(approved)} && {b} test "$({b} pwd -P)" = {shlex.quote(approved)} '
                           f'|| {{ {b} echo {shlex.quote(changed)} >&2; {b} exit 126; }}; {command}')
            shell = [login, '-lc', path + command]
            if refused:
                raise PermissionError(refused)
            folder = Path.home() / os.path.expanduser(native(job.get('cwd') or '~'))
            # The folder the user approved must still be the same folder, at the same real path.
            if approved and real_folder(str(folder)) != (approved, job['approved_folder']):
                raise PermissionError(changed)
            # A staged push unpacks from stdin the pieces the helper read and checked itself, as late as it can.
            if isinstance(job.get('copy'), dict) and job['copy'].get('staged'):
                archive = staged_archive(job['copy']['staged'], job.get('stdin'), data)
            env = None
            if WINDOWS:
                # The command travels in the environment, so Windows' command line rules and MSYS globbing never touch it.
                # A login shell stays in the job's folder (CHERE_INVOKING) and finds Git's tools (MSYSTEM). Commands too long
                # for one variable (32,767 characters) go through a file, created only after refusal checks pass. Unset
                # CLOUDROOM_COMMAND before eval so child processes never inherit it.
                if sandboxed:
                    windows_protect_data(data)
                    temp = windows_private_temp()
                full = path + command
                if len(full) > (8_000 if sandboxed else 30_000):  # All variables of a new sign-in session share 32,767.
                    command_file = (temp if sandboxed else self.folder) / f'command-{uuid.uuid4().hex}'
                    command_file.write_text(full, encoding='utf-8', newline='\n')
                    full = f'. {shlex.quote(posix(command_file))}'
                env = windows_job_env(full)
                if sandboxed:  # Git finds no saved login there, and must not open a window to ask for one.
                    env.update(TEMP=str(temp), TMP=str(temp), TMPDIR=posix(temp), GIT_ASKPASS='')
                shell = [login, '-lc', '__cloudroom_cmd=$CLOUDROOM_COMMAND; unset CLOUDROOM_COMMAND; eval "unset __cloudroom_cmd\n$__cloudroom_cmd"']
            elif sandboxed:
                temp, env = private_temp()
            with self.lock:
                if job['id'] in self.cancelled:
                    self.cancelled.discard(job['id'])
                    raise PermissionError('The agent stopped this command before it started, so it did not run.')
                if self.stopping:
                    raise PermissionError('Cloudroom on the Mac is stopping, so this command did not run. Try again in a minute.')
                # end_unwanted only ends what started before: Off or a sleeping sandbox counts from here on. A write
                # command too: approved after its sandbox slept, it would change the Mac with nobody to read the result.
                if core.key not in self.wanted:
                    raise PermissionError(MAC_UNWANTED)
                self.starting += 1
            # Outside the lock: a command that is slow to start never holds up other threads' commands or stops (#382).
            process, stopped = None, False
            try:
                if WINDOWS:
                    process, process.job = windows_start(shell, cwd=folder, env=env, sandboxed=sandboxed)
                else:
                    process = subprocess.Popen([*read_only(data, temp, self.mark, self.boot, mark), *shell] if sandboxed else shell, cwd=folder,
                                               env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
            finally:
                with self.lock:
                    self.starting -= 1
                    if process:
                        self.running[job['id']] = process
                        if sandboxed:
                            self.sandboxes[mark] = (core.key, None, process)
                        stopped = job['id'] in self.cancelled or sandboxed and (self.stopping or core.key not in self.wanted)
                    self.lock.notify_all()
            if stopped:  # A stop, or for a read-only command what end_unwanted and close end, came while it started.
                self.cancel(job['id'])
            output = {'stdout': bytearray(), 'stderr': bytearray()}
            def read(name):
                for chunk in iter(lambda: getattr(process, name).read1(65536), b''):
                    if len(output[name]) <= MAC_LIMIT:
                        output[name] += chunk
            def feed():
                with contextlib.suppress(OSError, ValueError):
                    if archive:  # Through a pipe too, so the command never gets the file.
                        shutil.copyfileobj(archive, process.stdin, 1024 * 1024)
                    else:
                        process.stdin.write(bytes.fromhex(job.get('stdin') or ''))
                    process.stdin.close()
            try:
                readers = [threading.Thread(target=read, args=(name,), daemon=True) for name in output]
                for thread in [*readers, threading.Thread(target=feed, daemon=True)]:
                    thread.start()
                result['code'] = process.wait()
                ended = sandboxed and (True if WINDOWS else end(mark))  # A read-only command leaves nothing running.
                for thread in readers:
                    thread.join(2)  # A background process may keep the pipe open.
            finally:
                with self.lock:
                    self.running.pop(job['id'], None)
                    handle = getattr(process, 'job', None)
                    if handle:
                        process.job = None
                    if sandboxed and (WINDOWS or locals().get('ended')):
                        self.sandboxes.pop(mark, None)
                    elif sandboxed and not WINDOWS:
                        self.sandboxes[mark], self.contained = (None, None, None), False  # end_unwanted keeps ending it.
                if handle:  # Read-only jobs end every child; Full/approved jobs let background processes keep running.
                    windows_stop(handle, sandboxed)
                if WINDOWS:
                    for pipe in (process.stdin, process.stdout, process.stderr):
                        with contextlib.suppress(OSError):
                            pipe.close()
            # SIGTRAP reaches us directly (-5) or through the login shell (128 + 5).
            if MAC_OS == 'macos' and sandboxed and not job.get('copy') and result['code'] in (-5, 133) and not any(output.values()):
                output['stderr'] += b"Cloudroom: macOS can stop App Store tools with SIGTRAP in the read-only sandbox. " + (
                    b"Ask the user to run the tool directly on the Mac.\n" if mac_level(self.enabled() or {}) == 'read-only' else
                    b"With Ask first, use `room-cli mac run --write ...` to request approval to run outside the sandbox.\n")
            # Blocked local connections or writes fail as EPERM / Permission denied / Access is denied.
            ro_signs = (b'not permitted', b'eperm', b"couldn't connect", b'permission denied', b'access is denied', b'could not read username') if WINDOWS else (b'not permitted', b'eperm', b"couldn't connect")
            if sandboxed and result['code'] and any(sign in output['stderr'].lower() for sign in ro_signs) and b'deadlock avoided' not in output['stderr'].lower():
                output['stderr'] += PUSH_HINT if job.get('copy') else (b"\nCloudroom: Mac access is Read-only, so commands cannot change the Mac, reach its local servers or sockets, or read SSH and cloud keys, the Keychain or Cloudroom's files. They may write only in $TMPDIR, which is removed when the command ends, and in /tmp/cloudroom.NAME, which keeps files to pull later. macOS mktemp ignores $TMPDIR unless given a path: use `mktemp -d -p \"$TMPDIR\"` or `mktemp \"$TMPDIR/x.XXXXXX\"`.\n"
                                     if mac_level(self.enabled() or {}) == 'read-only' else
                                     b"\nCloudroom: this ran read-only, without this Mac's local servers, sockets, SSH and cloud keys, Keychain, or Cloudroom's files. It may write only in $TMPDIR, which is removed when the command ends, and in /tmp/cloudroom.NAME, which keeps files to pull later. macOS mktemp ignores $TMPDIR unless given a path: use `mktemp -d -p \"$TMPDIR\"` or `mktemp \"$TMPDIR/x.XXXXXX\"`. To change the Mac or reach them, "
                                     b'rerun with `room-cli mac run --write ...`; the user approves it first.\n')
            # Blocking com.apple.SecurityServer hides macOS Keychain roots from tools forced onto the system CA store (#5384).
            if MAC_OS == 'macos' and sandboxed and result['code'] and any(sign in output['stderr'].lower() for sign in (b'unknown issuer', b'unknownissuer', b'local issuer certificate', b'verify the first certificate', b'certificate verify failed')):
                output['stderr'] += (b"\nCloudroom: Mac access is Read-only, so macOS Keychain root certificates are hidden. Use the tool's built-in certificates instead of the system store; never disable TLS certificate verification.\n"
                                     if mac_level(self.enabled() or {}) == 'read-only' else
                                     b"\nCloudroom: this ran read-only, so macOS Keychain root certificates are hidden. Use the tool's built-in certificates, or rerun with `room-cli mac run --write ...` (the user approves it first). Never disable TLS certificate verification.\n")
            # Reading an iCloud file that "Optimize Mac Storage" moved off the Mac downloads it, which the sandbox blocks (#144).
            if sandboxed and result['code'] and b'deadlock avoided' in output['stderr'].lower():
                output['stderr'] += b"\nCloudroom: this iCloud file isn't downloaded to the Mac, and read-only commands cannot download it. " + (
                    b"Mac access is Read-only, so ask the user to download it in Finder: Download Now, or Keep Downloaded so macOS doesn't move it off again.\n"
                    if mac_level(self.enabled() or {}) == 'read-only' else
                    b'Rerun your command with `room-cli mac run --write ...`: a read outside the sandbox downloads the file and waits for it. '
                    b"Or download it first with `room-cli mac run --write 'brctl download PATH'`. The user approves either.\n")
            # macOS Local Network privacy fails local connections as EHOSTUNREACH; only the DNS server, often the router, stays reachable (#2764).
            if MAC_OS == 'macos' and result['code'] and any(sign in output['stderr'].lower() for sign in (b'no route to host', b'ehostunreach')):
                output['stderr'] += LOCAL_NETWORK_HINT
            result['truncated'] = any(len(value) > MAC_LIMIT for value in output.values())
            result.update({name: bytes(value[:MAC_LIMIT]).hex() for name, value in output.items()})
        except Exception as error:  # Never leave Core hanging forever after `state: running` ACK.
            result['code'] = 126 if isinstance(error, PermissionError) else 127
            if getattr(error, 'winerror', None) == 225:  # ERROR_VIRUS_INFECTED: Defender or other antivirus blocked it.
                error = PermissionError("Windows security software blocked this command, so it did not run. Don't retry it; "
                                        'tell the user, who can check Windows Security → Protection history.')
            result['stderr'] = str(error).encode().hex()
        finally:
            if temp:
                shutil.rmtree(temp, ignore_errors=True)  # Never follows links the command left there.
            if archive:
                archive.close()
        if command_file:
            with contextlib.suppress(OSError):
                command_file.unlink()
        # Windows: a push that was stopped ran no trap, and an authorized push stopped or refused before it started never
        # cleaned its staged pieces, so remove what it left with Git's own rm. A push that ran to its end cleaned up itself.
        # rm runs in the user's own sign-in and follows Cygwin's link files, so it goes to a push's place only once the push
        # ran there as the user: refused, it made no unpack folder, and read-only, its folder may lead anywhere.
        gone = [*((job.get('leftovers') or []) if process is not None and not sandboxed else []), *staging]
        if WINDOWS and authorized and result['code'] and login and gone:
            for _ in range(3):
                with contextlib.suppress(OSError, subprocess.SubprocessError):
                    if not subprocess.run([str(Path(login).parent / 'rm.exe'), '-rf', '--', *gone], stdin=subprocess.DEVNULL,
                                          capture_output=True, timeout=120, creationflags=NO_WINDOW).returncode:
                        break
                time.sleep(2)
        # The result survives disconnects: retry until the VM accepts it, forgets the job, or an hour passes.
        deadline = time.monotonic() + 3600
        while time.monotonic() < deadline:
            try:
                deliver(post, result)
                return
            except ControlError as error:
                if error.code in (403, 404, 409, 413):
                    return
            except (OSError, ValueError):
                pass
            time.sleep(5)

    def cancel(self, job):
        handle = None
        with self.lock:
            process = self.running.get(job)
            if not process and job in self.taken:
                self.cancelled.add(job)
            elif process and WINDOWS:
                handle, process.job = getattr(process, 'job', None), None
        if process and WINDOWS:  # Its job object holds everything it started; without one, only the shell itself.
            with contextlib.suppress(OSError):
                if handle:
                    windows_stop(handle, True)
                else:
                    process.kill()
        elif process:
            def kill(signal_number):
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(process.pid, signal_number)
            kill(signal.SIGTERM)
            threading.Timer(2, kill, (signal.SIGKILL,)).start()


# Each core gets a check every 10 s, not 2 s: that cost about one new HTTPS connection a second on metered networks.
# Core trusts a report for 15 s (FRESH_SECONDS), and an agent's `room-cli preview` waits 30 s for this Mac.
POLL_SECONDS = 10
# Pairing gives the same answer until a sandbox wakes with a new token, so it repeats once a minute or after a failure.
PAIR_SECONDS = 60
PAIRED = {}  # core.key -> (pairing answer, when)


def paired(core, config, folder):
    saved = PAIRED.get(core.key)
    if saved and time.monotonic() - saved[1] < PAIR_SECONDS:
        return saved[0]
    PAIRED[core.key] = (core.request('/device', {'device': config['device'], 'public_key': identity(folder)}), time.monotonic())
    return PAIRED[core.key][0]


def rest(folder, seconds):
    """Waits `seconds`, or less when the app touches `woke` after waking a sandbox, so it is listed at once."""
    def touched():
        with contextlib.suppress(OSError):
            return (folder / 'woke').stat().st_mtime
    before, end = touched(), time.monotonic() + seconds
    while (left := end - time.monotonic()) > 0:
        time.sleep(min(left, 1))
        if touched() != before:
            return


def run(folder):
    tunnels = {}
    ports_file = folder / 'ports.json'
    ports = private_json(ports_file) if ports_file.exists() else {}
    prepare_due, refresh, authenticated, delay = 0, True, 0, 2
    denied, credential, troubled, pairing = None, None, None, None
    # A restart (app launch, update, or a setting change) shows a problem it had already shown at once, if it is still there.
    with contextlib.suppress(OSError, ValueError):
        if private_json(folder / 'status.json').get('detail'):
            troubled = time.monotonic() - PROBLEM_SECONDS
    def stop(*_):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, stop)
    with (folder / 'lock').open('a') as lock:
        claim(folder, lock)  # Before Mac jobs, so a second helper never takes any.
        jobs = MacJobs(folder)
        threading.Thread(target=jobs.serve, daemon=True).start()
        threading.Thread(target=listen, args=(folder,), daemon=True).start()
        try:
            while True:
                if dark_wake():
                    with contextlib.suppress(OSError):
                        save(folder / 'status.json', {'state': 'offline', 'checkedAt': int(time.time() * 1000)})
                    rest(folder, 5)
                    continue
                try:
                    config = private_json(folder / 'config.json')
                    # Windows Task Scheduler starts without NODE_EXTRA_CA_CERTS; apply the saved extra CA if set.
                    if WINDOWS and config.get('extraCaCerts') and os.environ.get('NODE_EXTRA_CA_CERTS') != config['extraCaCerts']:
                        os.environ['NODE_EXTRA_CA_CERTS'] = config['extraCaCerts']
                        network()
                    listed = cores(config)
                    vm = next((core for core in listed if not core.sandbox), None)
                    if vm and credential != vm.headers:
                        credential, prepare_due, refresh, denied = vm.headers, 0, True, None
                    if config.pop('revoked', False):
                        save(folder / 'config.json', config)
                    if vm and refresh and time.monotonic() >= prepare_due:
                        prepare_due = time.monotonic() + 60
                        try:
                            vm.prepare()
                            refresh, denied = False, None
                        except (OSError, ValueError) as error:
                            if isinstance(error, ControlError) and error.code in (401, 403):
                                denied = error
                    if denied:
                        raise denied
                    desired, reached, failure = {}, 0, None
                    for key in set(PAIRED) - {core.key for core in listed}:
                        del PAIRED[key]
                    # Sandboxes first, so a VM that turns this Mac away can't block their Mac access.
                    for core in sorted(listed, key=lambda core: not core.sandbox):
                        try:
                            metadata = paired(core, config, folder)
                            reached += core.sandbox
                            for entry in core.request('')['previews']:
                                port = entry['port']
                                if type(port) is not int or not 1024 <= port <= 65535 or not isinstance(entry['generation'], str):
                                    raise ValueError('Invalid preview registration')
                                desired[(core.key, port)] = (core, entry['generation'], metadata)
                        except (OSError, ValueError) as error:
                            PAIRED.pop(core.key, None)
                            if not core.sandbox:
                                raise  # A sandbox may fall asleep at any moment; the others keep working.
                            # An HTTP answer means this Mac reaches sandboxes and the sandbox side declined: paired with
                            # another Mac, still waking up, or about to leave the list. Only a network failure counts.
                            if getattr(error, 'code', None):
                                reached += 1
                            elif isinstance(cause(error), (OSError, http.client.HTTPException)):
                                failure = (error, core.url)
                    kind = type(cause(failure[0])) if failure and not reached else None
                    if kind is None:
                        PROBLEMS.pop('pairing', None)
                    elif kind is not pairing:  # Describe again only when the cause changes.
                        PROBLEMS['pairing'] = describe('pair', *failure)
                    pairing = kind
                    authenticated = time.monotonic()
                    failed = {key for key, tunnel in tunnels.items() if tunnel.process.poll() is not None}
                    refresh = refresh or bool(failed)
                    for key, tunnel in list(tunnels.items()):
                        wanted = desired.get(key)
                        if not wanted or wanted[1] != tunnel.generation or key in failed or tunnel.endpoint != wanted[2]:
                            tunnel.close(); del tunnels[key]
                    for key, (core, generation, metadata) in desired.items():
                        if key in tunnels:
                            continue
                        port = key[1]
                        name = f'{urllib.parse.urlsplit(core.url).hostname}:{port}' if core.sandbox else str(port)
                        local_port = ports.get(name, port)
                        if type(local_port) is not int or not 1024 <= local_port <= 65535:
                            local_port = port
                        try:
                            tunnels[key] = Tunnel(folder, core, port, generation, config['device'], metadata, config.get('allowPrivateSsh', False), local_port)
                        except OSError:
                            with contextlib.suppress(OSError, ValueError):
                                core.request('/report', {'device': config['device'], 'port': port, 'generation': generation,
                                                         'local_port': None, 'error': 'Local preview port unavailable'})
                            continue
                        ports[name] = tunnels[key].server.server_port
                        save(ports_file, ports)
                    def report(tunnel):
                        ready, why = tunnel.healthy()
                        error = None
                        if not ready:
                            # Nothing came back through the probe's own tunnel, so this says nothing about the app (#1798, #2016).
                            if tunnel.process.poll() is not None or tunnel.relay and why is not None:
                                error = 'Tunnel unavailable' if tunnel.relay else 'SSH connection unavailable'
                                # Cores that say `reasons` take where the tunnel stopped, such as the HTTP status it got (#3896).
                                if tunnel.relay and tunnel.endpoint.get('reasons') is True and why:
                                    error += ': ' + why
                            elif reachable(tunnel.socket_path):
                                error = 'Cloud HTTP server unavailable'
                        try:
                            tunnel.core.request('/report', {'device': config['device'], 'port': tunnel.port, 'generation': tunnel.generation,
                                                            'local_port': tunnel.server.server_port if ready else None, 'error': error})
                        except ControlError as failure:
                            if failure.code == 409:
                                PAIRED.pop(tunnel.core.key, None)  # Core lost this Mac's pairing: pair at the next check.
                            elif not tunnel.core.sandbox:
                                raise
                        except (OSError, ValueError):
                            if not tunnel.core.sandbox:
                                raise
                        return ready
                    with concurrent.futures.ThreadPoolExecutor() as pool:
                        ready = sum(pool.map(report, tunnels.values()))
                    # No awake sandbox reached: say why. A working VM keeps its previews; its own failures take the error path.
                    problem = None if vm or reached else PROBLEMS.get('sandboxes') or PROBLEMS.get('pairing')
                    troubled = (troubled or time.monotonic()) if problem else None
                    # Can't reach Cloudroom at all, twice in a row: no sandbox sleep explains that, so show it now.
                    fast = not reached and AWAKE['blocked'] >= 2
                    if problem and (fast or time.monotonic() - troubled >= PROBLEM_SECONDS):
                        save(folder / 'status.json', {'state': 'offline', 'message': problem[0], 'detail': problem[1], 'checkedAt': int(time.time() * 1000)})
                    else:
                        save(folder / 'status.json', {'state': 'connected', 'count': len(tunnels), 'ready': ready, 'checkedAt': int(time.time() * 1000)})
                    delay, wait = 2, POLL_SECONDS
                except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
                    refresh = True
                    PAIRED.clear()
                    if time.monotonic() - NET['at'] >= NETWORK_SECONDS:
                        network()  # An unreachable VM may sit behind a proxy that just changed.
                    transient = isinstance(error, (OSError, ControlError)) and not (isinstance(error, ControlError) and error.code not in (429, 500, 502, 503, 504))
                    if not transient or time.monotonic() - authenticated >= 15:
                        for tunnel in tunnels.values():
                            tunnel.close()
                        tunnels.clear()
                    save(folder / 'status.json', {'state': 'offline', 'message': str(error) if isinstance(error, ValueError) else 'Preview connection unavailable; reconnecting automatically', 'checkedAt': int(time.time() * 1000)})
                    delay = wait = min(delay * 2, 30) if not tunnels else 2
                rest(folder, wait)
        except KeyboardInterrupt:
            pass
        finally:
            if jobs:  # First, so a failing tunnel can't skip it.
                jobs.close()
            for tunnel in tunnels.values():
                tunnel.close()


def saved_path(value):
    """A PATH saved for later (the service's, config.json's shellPath) without the app's own $APPDIR or any AppImage
    folder: each is gone once its app exits, and anyone can then make it again in /tmp with a `git` in it (#5638).
    Each entry once, in its first place."""
    own = os.environ.get('APPDIR', '').rstrip('/')
    return ':'.join(dict.fromkeys(entry for entry in (value or '').split(':')
                                  if not (own and (entry == own or entry.startswith(own + '/')))
                                  and not any(part.startswith(('.mount_', 'appimage_extracted_')) for part in entry.split('/'))))


def label(folder):
    import hashlib
    return 'dev.cloudroom.preview.' + hashlib.sha256(str(folder).encode()).hexdigest()[:16]


def unit_file(name):
    return Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config') / 'systemd/user' / (name + '.service')


def polluted_unit(folder):
    """Linux: whether the installed service's own PATH has entries saved_path() drops, so a clean config.json can't keep it
    (#5638). Judged on its own, never against this process's PATH, which can change while the service is safe. A missing or
    unreadable one has none."""
    if sys.platform.startswith('linux'):
        with contextlib.suppress(OSError, ValueError):
            for line in unit_file(label(folder)).read_text().splitlines():
                if line.startswith('Environment="PATH=') and line.endswith('"'):  # As systemd() quotes it.
                    value = re.sub(r'\\(.)', r'\1', line[len('Environment="PATH='):-1].replace('%%', '%'))
                    return saved_path(value) != value
    return False


def systemd(folder, label, stop):
    unit = label + '.service'
    path = unit_file(label)
    def systemctl(*args):
        subprocess.run(['systemctl', '--user', *args], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if stop:
        if path.exists():
            systemctl('disable', '--now', unit)
            path.unlink()
            systemctl('daemon-reload')
        return
    quote = lambda value: '"' + str(value).replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%') + '"'
    command = ' '.join(quote(part) for part in [sys.executable, '-B', '-E', '-s', folder / 'client.py', 'run', folder])
    path.parent.mkdir(parents=True, exist_ok=True)
    env = ''.join(f'Environment={quote(name + "=" + value)}\n' for name, value in {'PATH': saved_path(os.environ.get('PATH', os.defpath)) or os.defpath, **extra_ca()}.items())
    path.write_text(f'[Service]\nExecStart={command}\n{env}Restart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n')
    systemctl('daemon-reload')
    systemctl('enable', '--now', unit)


# A start can be slow at login, or macOS can block the helper from running in the background (#109).
LOGIN_ITEMS = 'Wait a minute, or allow Cloudroom in System Settings > General > Login Items'
# Runs the helper under the signed Cloudroom app, so macOS applies Cloudroom's Desktop/Documents/Downloads permission, not python3's.
LAUNCHER = ("const e={...process.env};delete e.ELECTRON_RUN_AS_NODE;"
            "const c=require('child_process').spawn(process.argv[1],process.argv.slice(2),{stdio:'inherit',env:e});"
            "for(const s of['SIGTERM','SIGINT','SIGHUP'])process.on(s,()=>c.kill(s));c.on('exit',code=>process.exit(code??1))")


def running(folder):
    """Whether a helper holds this folder's lock."""
    with (folder / 'lock').open('a') as lock:
        try:
            exclusive(lock)
        except BlockingIOError:
            return True
        if WINDOWS:  # Elsewhere closing the file unlocks it.
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        return False


def claim(folder, lock):
    """Take the folder's lock (a running() check may hold it for a moment). Windows: also drop an old stop request, confirm
    the start to the launcher, and exit as soon as a stop request arrives."""
    deadline = time.monotonic() + 5
    while True:
        try:
            exclusive(lock)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(.05)
    if not WINDOWS:
        return
    (folder / 'stop').unlink(missing_ok=True)
    token = os.environ.get('CLOUDROOM_PREVIEW_START')
    if not token:
        with contextlib.suppress(OSError):
            token = (folder / 'start.token').read_text().strip()
            (folder / 'start.token').unlink(missing_ok=True)
    if token:
        (folder / 'started').write_text(token)
    def watch():
        while not (folder / 'stop').exists():
            time.sleep(.2)
        os._exit(0)
    threading.Thread(target=watch, daemon=True).start()


@contextlib.contextmanager
def serialized(folder):
    """Windows: one start or stop at a time."""
    with (folder / 'control.lock').open('a') as lock:
        deadline = time.monotonic() + 30
        while True:
            try:
                exclusive(lock)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise OSError('Another preview start or stop is still running')
                time.sleep(.1)
        try:
            yield
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def windows_task_xml(folder):
    """Per-user Windows Task Scheduler XML matching macOS launchd (AtLogon + RestartOnFailure, no admin, hidden)."""
    exe = Path(sys.executable).with_name('pythonw.exe')
    cmd = str(exe if exe.is_file() else sys.executable)
    args = subprocess.list2cmdline(['-B', '-E', '-s', '-X', 'utf8', str(folder / 'client.py'), 'run', str(folder)])
    user = os.environ.get('USERNAME') or ''
    domain = os.environ.get('USERDOMAIN') or ''
    uid = f'{domain}\\{user}' if domain and user else user
    user_tag = f'<UserId>{xml_escape(uid)}</UserId>' if uid else ''
    return (
        '<?xml version="1.0" encoding="UTF-16"?>'
        '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">'
        f'<Triggers><LogonTrigger><Enabled>true</Enabled>{user_tag}</LogonTrigger></Triggers>'
        f'<Principals><Principal id="Author">{user_tag}<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>'
        '<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'
        '<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>'
        '<AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable>'
        '<ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Hidden>true</Hidden>'
        '<Priority>5</Priority>'
        '<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings>'
        f'<Actions Context="Author"><Exec><Command>{xml_escape(cmd)}</Command><Arguments>{xml_escape(args)}</Arguments></Exec></Actions>'
        '</Task>'
    )


def windows_task(folder, stop):
    """Registers/runs or deletes the per-user Scheduled Task for this helper. Returns True if Task Scheduler took it."""
    schtasks = str(Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32' / 'schtasks.exe')
    name = label(folder)
    xml_path = folder / 'task.xml'
    if stop:
        for args in (('/End', '/TN', name), ('/Delete', '/F', '/TN', name)):
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                subprocess.run([schtasks, *args], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, creationflags=NO_WINDOW)
        xml_path.unlink(missing_ok=True)
        (folder / 'start.token').unlink(missing_ok=True)
        return True
    if os.environ.get('CLOUDROOM_PREVIEW_NO_TASK'):
        return False
    try:
        xml_path.write_bytes(windows_task_xml(folder).encode('utf-16'))
        created = subprocess.run([schtasks, '/Create', '/TN', name, '/XML', str(xml_path), '/F'],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15, creationflags=NO_WINDOW)
        if created.returncode != 0:
            return False
        started = subprocess.run([schtasks, '/Run', '/TN', name],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15, creationflags=NO_WINDOW)
        return started.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def windows(folder, stop):
    """Windows helper lifecycle: per-user Scheduled Task (AtLogon + RestartOnFailure, parity with macOS launchd),
    falling back to a detached process if Task Scheduler is unavailable. A stop deletes the task before exiting so
    updates (`installer.nsh pause`) and sign-out never race with an automatic restart."""
    with serialized(folder):
        if stop:
            windows_task(folder, True)
            if running(folder):
                (folder / 'stop').write_text('')
            deadline = time.monotonic() + 10
            while running(folder):
                if time.monotonic() >= deadline:
                    raise OSError('Preview helper did not stop')
                time.sleep(.1)
            return
        if running(folder):
            raise OSError('Preview helper is already running')
        start = uuid.uuid4().hex
        (folder / 'started').unlink(missing_ok=True)
        # The helper needs these before it confirms, and its own error is lost once it detaches (#2459).
        (folder / 'stop').unlink(missing_ok=True)
        if (folder / 'ports.json').exists():
            (folder / 'ports.json').open('rb').close()
        (folder / 'start.token').write_text(start)
        if windows_task(folder, False):
            deadline = time.monotonic() + 25  # A busy PC needs over 8 s to start Python.
            while time.monotonic() < deadline:
                with contextlib.suppress(OSError):
                    if (folder / 'started').read_text() == start:
                        return
                time.sleep(.1)
            if running(folder):
                return
            windows_task(folder, True)
        (folder / 'start.token').unlink(missing_ok=True)
        # Fallback when Task Scheduler is disabled/restricted: detached process with breakaway.
        # UTF-8 mode (-X utf8): -E ignores PYTHONUTF8, and Windows' code page can't encode every character (#958).
        command = [sys.executable, '-B', '-E', '-s', '-X', 'utf8', str(folder / 'client.py'), 'run', str(folder)]
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
        for extra in (subprocess.CREATE_BREAKAWAY_FROM_JOB, 0):  # Outlive the app's job object when it allows that.
            try:
                process = subprocess.Popen(command, creationflags=flags | extra, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                           stderr=subprocess.DEVNULL, close_fds=True, env={**os.environ, 'CLOUDROOM_PREVIEW_START': start})
                break
            except OSError:
                if not extra:
                    raise
        deadline = time.monotonic() + 25
        while True:
            with contextlib.suppress(OSError):
                if (folder / 'started').read_text() == start:
                    return
            if process.poll() is not None or time.monotonic() >= deadline:
                process.kill()  # Our own child's handle, never a stale id: a helper that missed its start never runs late.
                raise OSError('Preview helper did not start')
            time.sleep(.1)


def launch(folder, stop=False):
    if sys.platform.startswith('linux'):
        return systemd(folder, label(folder), stop)
    if WINDOWS:
        return windows(folder, stop)
    if sys.platform != 'darwin':
        raise ValueError('Use run for foreground helpers outside macOS and Linux')
    name = label(folder)
    domain = f'gui/{os.getuid()}'
    path = Path.home() / 'Library/LaunchAgents' / (name + '.plist')
    if stop:
        subprocess.run(['launchctl', 'bootout', domain + '/' + name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 10
        while subprocess.run(['launchctl', 'print', domain + '/' + name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
            if time.monotonic() >= deadline:
                raise OSError('Preview helper did not stop')
            time.sleep(.1)
        with (folder / 'lock').open('a') as lock:
            while True:
                try:
                    exclusive(lock)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise OSError('Previous preview helper is still shutting down')
                    time.sleep(.1)
        path.unlink(missing_ok=True); return
    command = [sys.executable, '-B', '-E', '-s', str(folder / 'client.py'), 'run', str(folder)]
    # Not ProcessType Background: macOS then throttles the helper's CPU and network, and on a busy Mac it misses
    # Core's Mac job deadlines (30 s to attach, 10 s to answer), so cloud agents see 'Mac unavailable'.
    job = {'Label': name, 'ProgramArguments': command, 'RunAtLoad': True, 'KeepAlive': True, 'ThrottleInterval': 5}
    launcher = private_json(folder / 'config.json').get('launcher')
    if launcher:
        job.update(ProgramArguments=[launcher, '-e', LAUNCHER, *command], EnvironmentVariables={'ELECTRON_RUN_AS_NODE': '1'})
    if extra_ca():
        job['EnvironmentVariables'] = {**job.get('EnvironmentVariables', {}), **extra_ca()}
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('wb') as file:
        plistlib.dump(job, file)
    started = subprocess.run(['launchctl', 'bootstrap', domain, str(path)], capture_output=True)
    if started.returncode:
        reason = ' '.join(started.stderr.decode(errors='replace').split())[:150]
        raise OSError(f'launchctl failed (exit code {started.returncode})' + (': ' + reason if reason else '') + '. ' + LOGIN_ITEMS)
    # launchd can register the job without starting it (#5562). Without -k, a concurrent start is left alone.
    if not running(folder):
        subprocess.run(['launchctl', 'kickstart', domain + '/' + name], capture_output=True)


def grant_user(folder):
    """Windows: mkdir's 0o700 gives the user only OWNER RIGHTS, so a file an elevated Cloudroom or installer writes here
    belongs to Administrators and the normal app can't open it (#2459). Name the user too; new files inherit it. Best effort,
    and only with the user's normal token: an elevated grant could reach a folder the user may not change."""
    import ctypes
    system = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32'
    run = lambda *command: subprocess.run(command, capture_output=True, text=True, timeout=5, creationflags=subprocess.CREATE_NO_WINDOW)
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        if ctypes.windll.shell32.IsUserAnAdmin():
            return
        # Not while a file is already blocked: icacls would pin its entries, and then the repair in Settings would fail.
        for path in folder.iterdir():
            if path.is_file():
                path.open('rb').close()
        sid = run(str(system / 'whoami.exe'), '/user', '/fo', 'csv', '/nh').stdout.strip().split(',')[-1].strip('"')
        if sid.startswith('S-1-'):
            run(str(system / 'icacls.exe'), str(folder), '/grant', f'*{sid}:(OI)(CI)F', '/C', '/Q')


def parked(folder, account):
    """Where an account's setup waits while another account is signed in (#109)."""
    return folder.with_name(folder.name + '-' + (str(uuid.UUID(account)) if account else 'none'))


def configure(folder, connection_file, activate, allow_private, mac_access=None, launcher=None, restart=False, own=False, grant=True, computer=None):
    connection = private_json(connection_file)
    # Sandbox-only accounts have no VM address; their cores come from the website while awake.
    binding = [(connection.get('url') or 'sandboxes').rstrip('/'), (connection.get('account') or {}).get('id')]
    computer = hashlib.sha256(f'{binding[1]}:{computer}'.encode()).hexdigest() if binding[1] and computer else None
    old = private_json(folder / 'config.json') if (folder / 'config.json').exists() else None
    # The same account may move from its VM to sandboxes. Another account never reuses this setup's key or device: its folder
    # waits beside this one, and an account that signs in again gets its own back, so sandboxes that slept through the
    # switch still know its device (#109). Each step is one rename, so nothing is lost halfway.
    if old and old['binding'][1] != binding[1]:
        launch(folder, stop=True)
        if running(folder):  # Linux skips a helper whose unit file is gone.
            raise OSError('The previous helper is still running')
        shutil.rmtree(parked(folder, old['binding'][1]), ignore_errors=True)  # A stale copy; this folder is newer.
        folder.rename(parked(folder, old['binding'][1]))
        old = None
    if not old and parked(folder, binding[1]).is_dir():
        shutil.rmtree(folder, ignore_errors=True)  # No setup in it.
        parked(folder, binding[1]).rename(folder)
        old = private_json(folder / 'config.json') if (folder / 'config.json').exists() else None
    folder.mkdir(mode=0o700, parents=True, exist_ok=True); folder.chmod(0o700)
    if WINDOWS and grant:  # The folder this account uses, before any helper file is written; each launch also fixes an older one.
        grant_user(folder)
    source = Path(__file__).resolve()
    target = folder / 'client.py'
    allow_private = bool(allow_private if allow_private is not None else (old or {}).get('allowPrivateSsh', False))
    mac_access = mac_access if mac_access is not None else mac_level(old or {})
    # App updates replace these files; restart so macOS can still name the helper for Desktop/Documents/Downloads access.
    # restart: each app launch also restarts the helper so newly granted Full Disk Access applies.
    binary = [os.stat(path).st_ino for path in (launcher, sys.executable) if path]
    # A self-hosted website (the app's CLOUDROOM_WEBSITE_URL); launchd starts the helper without the app's environment.
    trusted = os.environ.get('CLOUDROOM_WEBSITE_URL', '').strip().rstrip('/')
    trusted = trusted if trusted.startswith('https://') else None
    # The PATH the app read from an interactive login shell (/bin/zsh on macOS), without the app's own entries such as its
    # bundled git or AppImage folder. launchd starts the helper with a bare PATH, so Mac jobs add this one. A failed lookup
    # (unset) keeps the last good one, so a slow launch neither loses it nor restarts the helper (#338), cleaned too, so an
    # install that saved AppImage folders heals (#5638).
    shell_path = saved_path(os.environ.get('CLOUDROOM_SHELL_PATH')) or saved_path((old or {}).get('shellPath')) or None
    # The app's own loopback server, so a nested room-cli in a Mac job reaches this app (#1243, #1290).
    server_url = os.environ.get('CLOUDROOM_SERVER_URL') or None
    # Windows: the folder of the app's bundled room-cli, for Mac jobs' PATH (#958). Each launch reconfigures, so updates follow.
    room_cli = os.environ.get('CLOUDROOM_ROOM_CLI') or None
    # The service's extra CA (#3118): saved, so a changed or cleared one rewrites the service.
    extra = extra_ca().get('NODE_EXTRA_CA_CERTS')
    if (activate and not restart and old and old['binding'] == binding and old.get('connectionFile') == str(connection_file)
            and old.get('allowPrivateSsh', False) == allow_private and old.get('macAccess') == mac_access
            and old.get('launcher') == launcher and old.get('binary') == binary and old.get('ownThreads', False) == own
            and old.get('website') == trusted and old.get('shellPath') == shell_path and old.get('serverUrl') == server_url and old.get('roomCli') == room_cli
            and old.get('computer') == computer and old.get('extraCaCerts') == extra and target.is_file() and target.read_bytes() == source.read_bytes()
            and not polluted_unit(folder)):
        if WINDOWS:
            if running(folder):
                return {'enabled': True}
        else:
            check = ['systemctl', '--user', 'is-active', '--quiet', label(folder) + '.service'] if sys.platform.startswith('linux') else ['launchctl', 'print', f'gui/{os.getuid()}/' + label(folder)]
            if subprocess.run(check, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0 and running(folder):
                return {'enabled': True}
    if activate:
        launch(folder, stop=True)
    if source != target:
        temporary = folder / 'client.pending'
        temporary.write_bytes(source.read_bytes()); temporary.chmod(0o600); temporary.replace(target)
    config = {'device': old['device'] if old else uuid.uuid4().hex, 'binding': binding, 'connectionFile': str(connection_file),
              'allowPrivateSsh': allow_private, 'macAccess': mac_access, 'launcher': launcher, 'binary': binary, **({'ownThreads': True} if own else {}),
              **({'computer': computer} if computer else {}),
              **({'shellPath': shell_path} if shell_path else {}), **({'website': trusted} if trusted else {}),
              **({'serverUrl': server_url} if server_url else {}), **({'roomCli': room_cli} if room_cli else {}),
              **({'extraCaCerts': extra} if extra else {})}
    save(folder / 'config.json', config)
    identity(folder)
    if activate:
        launch(folder)
        # launchd can take the job and never run it, say when macOS blocks Cloudroom's background items (#109).
        deadline = time.monotonic() + 10
        while not running(folder):
            if time.monotonic() >= deadline:
                raise OSError("The helper didn't start" + ('. ' + LOGIN_ITEMS if sys.platform == 'darwin' else ''))
            time.sleep(.2)
    return {'enabled': True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['configure', 'run', 'status', 'stop', 'pause'])
    parser.add_argument('directory', type=Path)
    parser.add_argument('--connection', type=Path)
    parser.add_argument('--no-start', action='store_true')
    parser.add_argument('--allow-private-ssh', action='store_true', default=None, help='Explicitly allow a self-hosted private/loopback SSH address')
    parser.add_argument('--mac-access', choices=['on', *MAC_LEVELS], help='How much cloud agents may do on this Mac (ADR 0113, 0186); on means full')
    parser.add_argument('--launcher', type=Path, help='Signed Cloudroom executable that starts the macOS helper in Node mode')
    parser.add_argument('--restart', action='store_true', help='Restart a running helper even if its setup is unchanged')
    parser.add_argument('--computer', help='Account-specific code from the local random picker ID')
    parser.add_argument('--own-threads', action='store_true', help='Cloudroom Dev: use only the sandboxes of threads this app woke')
    args = parser.parse_args()
    folder = args.directory.expanduser().resolve()
    # Windows: no access grant through a junction or link, which could point it at another folder (#2459).
    grant = os.path.normcase(os.path.abspath(args.directory.expanduser())) == os.path.normcase(str(folder))
    if args.command == 'configure':
        if args.connection is None:
            raise ValueError('--connection is required')
        print(json.dumps(configure(folder, args.connection.expanduser().resolve(strict=True), not args.no_start, args.allow_private_ssh,
                                   'full' if args.mac_access == 'on' else args.mac_access,
                                   str(args.launcher.resolve(strict=True)) if args.launcher else None, args.restart, args.own_threads, grant, args.computer)))
    elif args.command == 'run':
        run(folder)
    elif args.command in {'stop', 'pause'}:
        launch(folder, stop=True)
        if args.command == 'pause':
            save(folder / 'status.json', {'state': 'offline', 'checkedAt': int(time.time() * 1000)})
            print('{"paused":true}')
            return
        config = private_json(folder / 'config.json')
        if not config.get('revoked', False):
            # Best effort: a sleeping sandbox or an archived VM must never block sign-out. Ask 32 cores at a time, so
            # open files stay far below macOS's 256, and stop waiting after 12 s, inside the app's 20 s (#1691).
            path = '/device/' + config['device']
            def revoke():
                for core in pending:  # One shared iterator: each core is asked once.
                    with contextlib.suppress(OSError, ValueError):
                        core.request(path, method='DELETE')
            deadline = time.monotonic() + 12
            pending = iter(cores(config))
            asks = [threading.Thread(target=revoke, daemon=True) for _ in range(32)]
            for ask in asks:
                ask.start()
            for ask in asks:
                ask.join(max(0, deadline - time.monotonic()))
            config['revoked'] = True
            save(folder / 'config.json', config)
        save(folder / 'status.json', {'state': 'offline', 'checkedAt': int(time.time() * 1000)})
        print('{"stopped":true}')
    else:
        print(json.dumps(private_json(folder / 'status.json')))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        # The real cause, so Settings can show it (#109). A failed launchctl says why on stderr.
        text = str(error) if isinstance(error, (ValueError, OSError)) else f'{type(error).__name__}: {error}'
        if isinstance(error, subprocess.CalledProcessError):
            output = error.stderr.decode(errors='replace') if isinstance(error.stderr, bytes) else error.stderr or ''
            text = f'{Path(str(error.cmd[0])).name} failed (exit code {error.returncode})' + (': ' + ' '.join(output.split()) if output.strip() else '')
        print(text[:300], file=sys.stderr)
        sys.exit(1)
