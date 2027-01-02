#!/usr/bin/env python3
"""Deterministic Rust HTTP/Codex-protocol checks; no inference or database required."""
import fcntl
import json
import os
import re
from pathlib import Path
import signal
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid

from core_e2e import BINARY, Service, run, until, next_event


# A child reply longer than the journal keeps (32768 chars), with an end that a cut copy loses.
LONG_REPLY = "x" * 40000 + " END"

def codex():
    native = str(uuid.uuid4())
    path = Path(os.environ["CODEX_HOME"]) / "sessions" / (native + ".jsonl")
    path.parent.mkdir(exist_ok=True)
    path.write_text('{"fixture":"start"}\n')
    children, turn, slow_exit, goal = {}, "", False, None
    login_cancelled = threading.Event()

    def finish_login(login_id):
        while not login_cancelled.wait(.02):
            if Path('auth-finish').exists():
                success = Path('auth-finish').read_text() == 'success'
                if success: Path('auth-state').write_text('ready')
                send({'method': 'account/login/completed', 'params': {'loginId': login_id, 'success': success, 'error': None if success else 'PRIVATE-AUTH-ERROR-CANARY'}})
                return

    def send(message):
        print(json.dumps(message), flush=True)

    def event(method, **params):
        send({"method": method, "params": {"threadId": native, **params}})

    try:
        for line in sys.stdin:
            message = json.loads(line)
            if "id" not in message:
                continue
            method, params, result = message["method"], message.get("params", {}), {}
            if method == 'account/read':
                mode = Path('auth-state').read_text() if Path('auth-state').exists() else 'ready'
                result = {'account': None if mode == 'missing' else {'type': 'chatgpt', 'email': 'fixture@example.invalid', 'planType': 'plus'}, 'requiresOpenaiAuth': True}
            elif method == 'account/rateLimits/read':
                mode = Path('auth-state').read_text() if Path('auth-state').exists() else 'ready'
                if mode in ('offline', 'unauthorized'):
                    send({'id': message['id'], 'error': {'code': -1, 'message': '401 Unauthorized' if mode == 'unauthorized' else 'Network unavailable'}})
                    continue
                result = {'rateLimits': {'primary': {'usedPercent': 100 if mode in ('limited', 'credits') else 0}, 'secondary': None, 'credits': {'hasCredits': mode == 'credits', 'unlimited': False}}}
            elif method == 'account/login/start':
                login_id = 'fixture-login'
                with Path('auth-attempts').open('a') as file: file.write('login\n')
                result = {'type': 'chatgptDeviceCode', 'loginId': login_id, 'verificationUrl': 'https://auth.openai.com/codex/device', 'userCode': 'TEST-1234'}
                threading.Thread(target=finish_login, args=(login_id,), daemon=True).start()
            elif method == 'account/login/cancel':
                login_cancelled.set()
                result = {'status': 'canceled'}
            elif method == "model/list":
                if Path("count-model-list").exists():
                    with Path("model-list-calls").open("a") as file: file.write("1\n")
                # models-fail: `exit` crashes the probe, `reject` refuses the list (#819).
                fail = Path("models-fail").read_text() if Path("models-fail").exists() else ""
                if fail == "exit": os._exit(1)
                if fail == "reject":
                    send({"id": message["id"], "error": {"code": -1, "message": "fixture model listing rejected"}})
                    continue
                result = {"data": [
                    {"model": "fixture", "supportedReasoningEfforts": [{"reasoningEffort": level} for level in ["low", "medium", "high", "xhigh", "max"]]},
                    {"model": "basic", "supportedReasoningEfforts": [{"reasoningEffort": "high"}]},
                ], "nextCursor": None}
            elif method == "thread/start":
                if params["model"] == "start-fails":
                    send({"id": message["id"], "error": {"code": -32602, "message": "model start-fails is unavailable\nsign in again"}})
                    continue
                with path.open("a") as file:
                    file.write(json.dumps({"fixture": "launch", "reasoning": params.get("config", {}).get("model_reasoning_effort")}) + "\n")
                if params["model"] == "late-rollout":
                    path.unlink()  # Codex can report the path before writing the first turn.
                slow_exit = params["model"] == "slow-exit"
                result = {"thread": {"id": native, "path": str(path)}, "model": params["model"]}
            elif method == "thread/resume":
                if Path("hold-resume").exists():
                    Path("resume-ready").touch()
                    Path(params['threadId']+'.resume-ready').touch()
                    while not Path("release-resume").exists():
                        time.sleep(.01)
                if Path("reject-resume").exists():
                    send({"id": message["id"], "error": {"code": -32602, "message": "resume rejected"}})
                    continue
                # Reattach to the caller's existing rollout and append to the same file. Real Codex writes it on the
                # first turn, so a thread that never ran one has none to resume.
                native = params["threadId"]
                path = Path(os.environ["CODEX_HOME"]) / "sessions" / (native + ".jsonl")
                if not path.exists():
                    send({"id": message["id"], "error": {"code": -32600, "message": f"no rollout found for thread id {native}"}})
                    continue
                result = {"thread": {"id": native, "path": str(path)}, "model": params["model"]}
            elif method == "thread/settings/update":
                with path.open("a") as file: file.write(json.dumps({"fixture": "settings", "speed": params["serviceTier"]}) + "\n")
                send({"id": message["id"], "result": {}})
            elif method == "turn/start":
                with path.open("a") as file:
                    file.write(json.dumps({"fixture": "turn", "reasoning": params.get("effort"), "speed": params.get("serviceTierForTurn"), "text": params["input"][0]["text"]}) + "\n")
                with Path(native + ".requests").open("a") as audit:
                    audit.write(params["clientUserMessageId"] + "\n")
                text = params["input"][0]["text"]
                if text == "crash":
                    Path("crash-ready").touch()
                    while not Path("release-crash").exists():
                        time.sleep(.01)
                    os.kill(os.getpid(), signal.SIGTERM)  # Unexpected signal exit, without triggering macOS CrashReporter (#2360).
                if text in ("reject", "late-reject"):
                    if text == "late-reject":
                        Path("reject-ready").touch()
                        while not Path("release-reject").exists():
                            time.sleep(.01)
                    send({"id": message["id"], "error": {"code": -32602, "message": "fixture rejection"}})
                    if text == "late-reject":
                        while not Path("finish-reject").exists():
                            time.sleep(.01)
                    continue
                if text == "no-reply":
                    Path("no-reply").touch()
                    continue
                if text in ("delay", "limit-delay") or text.startswith("delay "):
                    while not Path("release").exists():
                        time.sleep(.02)
                turn = str(uuid.uuid4())
                if text == "limit-delay":
                    # Ends like Codex's plan limit, resetting in 2 minutes.
                    send({"id": message["id"], "result": {"turn": {"id": turn}}})
                    event("turn/started", turn={"id": turn, "status": "inProgress"})
                    window = {"usedPercent": 100, "windowDurationMins": 300, "resetsAt": int(time.time()) + 120}
                    event("account/rateLimits/updated", rateLimits={"limitId": "codex", "primary": window})
                    event("turn/completed", turn={"id": turn, "status": "failed", "error": {"message": "You've hit your usage limit.", "codexErrorInfo": "usageLimitExceeded"}})
                    continue
                reply = {"id": message["id"], "result": {"turn": {"id": turn}}}
                if Path('auth-state').exists() and Path('auth-state').read_text() == 'unauthorized':
                    # OpenAI refuses to renew the login, as real Codex reports it.
                    refused = {"message": "Your access token could not be refreshed because your refresh token was already used.", "codexErrorInfo": "unauthorized"}
                    send(reply); event("turn/started", turn={"id": turn, "status": "inProgress"})
                    event("error", turnId=turn, error=refused, willRetry=False)
                    event("turn/completed", turn={"id": turn, "status": "failed", "error": refused})
                    continue
                if text == "reply-first":
                    send(reply)
                    time.sleep(.05)
                event("turn/started", turn={"id": turn, "status": "inProgress"})
                if text == "finish-first":
                    event("turn/completed", turn={"id": turn, "status": "completed"})
                    time.sleep(.05)
                    send(reply)
                    continue
                if text == "unsure":
                    # Its start's answer lacks the turn ID, so Core can't be sure it started, yet it runs (#1579).
                    send({"id": message["id"], "result": {}})
                    continue
                if text != "reply-first":
                    send(reply)
                if text == "hold-turn":
                    continue
                if text == "local-tool":
                    call = {"threadId": native, "turnId": turn, "callId": "call", "tool": "video_review_submit", "arguments": {}}
                    send({"id": 0, "method": "item/tool/call", "params": call})
                    tool = json.loads(next(sys.stdin))
                    send({"id": 1, "method": "item/tool/requestUserInput", "params": {"threadId": native, "turnId": turn}})
                    Path("tool-replies").write_text(json.dumps([tool, json.loads(next(sys.stdin))]))
                if text == "hold":
                    job = f"from pathlib import Path; import time\nfor n in range(300):\n Path('{native}.ticks').write_text(str(n)); time.sleep(.1)\n"
                    child = subprocess.Popen([sys.executable, "-c", job], start_new_session=True,
                                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    children[str(child.pid)] = child
                    Path(native + ".pid").write_text(str(child.pid))
                    event("item/started", turnId=turn, item={"id": "tool", "type": "commandExecution", "processId": str(child.pid)})
                elif text == "hang":
                    time.sleep(30)
                elif text == "long":
                    event("item/completed", turnId=turn, item={"id": "text", "type": "agentMessage", "text": LONG_REPLY})
                    event("turn/completed", turn={"id": turn, "status": "completed"})
                else:
                    event("item/agentMessage/delta", turnId=turn, itemId="text", delta="hello")
                    if text.endswith("spend"):
                        # Codex's running totals, which grow each turn: its input counts the cache reads.
                        n = sum(1 for line in path.open() if "spend" in line)
                        total = {"inputTokens": 1000 * n, "cachedInputTokens": 400 * n, "outputTokens": 50 * n, "totalTokens": 1050 * n}
                        event("thread/tokenUsage/updated", tokenUsage={"total": total, "last": total, "modelContextWindow": 200000})
                    event("turn/completed", turn={"id": turn, "status": "completed"})
                if text == "goal":
                    # Codex continues an active goal on its own: a turn nobody requested.
                    goal = {"objective": "fixture goal", "status": "active", "tokenBudget": None, "tokensUsed": 0, "timeUsedSeconds": 0}
                    turn = str(uuid.uuid4())
                    event("turn/started", turn={"id": turn, "status": "inProgress"})
                    event("item/agentMessage/delta", turnId=turn, itemId="goal", delta="continuing")
                    Path("goal-turn").write_text(turn)
                continue
            elif method == "thread/goal/get":
                result = {"goal": goal}
            elif method == "thread/goal/set":
                with Path(native + ".goal").open("a") as file:
                    file.write(json.dumps(params) + "\n")
                goal = {**(goal or {}), "status": params.get("status", "active")}
                result = {"goal": goal}
            elif method == "turn/interrupt":
                while Path("hold-interrupt").exists():
                    time.sleep(.01)
                event("turn/completed", turn={"id": turn, "status": "interrupted"})
            elif method == "thread/backgroundTerminals/terminate":
                child = children.pop(params["processId"], None)
                if child:
                    child.kill(); child.wait()
                result = {"terminated": child is not None}
            elif method == "thread/backgroundTerminals/clean":
                for child in children.values():
                    child.kill(); child.wait()
                children.clear()
            elif method == "turn/steer":
                if params.get("expectedTurnId") != turn:
                    send({"id": message["id"], "error": {"code": -32602, "message": "steer target is no longer active"}})
                    continue
                if Path("steer-refuse").exists():
                    send({"id": message["id"], "error": {"code": -32602, "message": "fixture refuses the steer"}})
                    continue
                if Path("steer-die").exists():
                    os._exit(1)  # The agent dies with the steer unconfirmed.
                if Path("steer-late").exists():
                    # The turn ends before the agent confirms the steer (#1579).
                    event("turn/completed", turn={"id": turn, "status": "completed"})
                    time.sleep(.3)
            elif method == "thread/compact/start":
                with Path(native + ".requests").open("a") as audit:
                    audit.write("/compact\n")
                mode = Path('compact-mode').read_text() if Path('compact-mode').exists() else 'legacy'
                if mode == 'reject':
                    send({'id': message['id'], 'error': {'code': -32602, 'message': 'compact rejected'}})
                    continue
                if mode == 'legacy':
                    event("thread/compacted", turn={"id": turn or "compact", "status": "completed"})
                else:
                    send({'id': message['id'], 'result': {}})
                    turn = str(uuid.uuid4())
                    event('turn/started', turn={'id': turn, 'status': 'inProgress'})
                    event('item/started', turnId=turn, item={'id': 'compact', 'type': 'contextCompaction'})
                    event('turn/completed', threadId='another-thread', turn={'id': turn, 'status': 'completed'})
                    event('turn/completed', turn={'id': 'another-turn', 'status': 'completed'})
                    Path('compact-ready').touch()
                    while not Path('release-compact').exists(): time.sleep(.01)
                    event('item/completed', turnId=turn, item={'id': 'compact', 'type': 'contextCompaction'})
                    event('turn/completed', turn={'id': turn, 'status': mode})
                    event('turn/completed', turn={'id': turn, 'status': mode})
                    continue
            elif method == "thread/fork":
                if Path("hold-fork").exists():
                    Path("fork-ready").touch()
                    while not Path("release-fork").exists():
                        time.sleep(.01)
                if Path("crash-fork").exists():
                    os.kill(os.getpid(), signal.SIGTERM)  # The harness dies before it answers (#4166).
                forked = str(uuid.uuid4())
                forked_path = Path(os.environ["CODEX_HOME"]) / "sessions" / (forked + ".jsonl")
                forked_path.write_text('{"fixture":"fork"}\n')
                result = {"thread": {"id": forked, "path": str(forked_path)}}
                native, path = forked, forked_path
            send({"id": message["id"], "result": result})
    finally:
        if slow_exit:
            with open(os.devnull, "w") as sink:
                os.dup2(sink.fileno(), 1)
            time.sleep(.6)
        for child in children.values():
            child.kill(); child.wait()
        with path.open("a") as file:
            file.write('{"fixture":"shutdown"}\n')


class ReplayTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="cloudroom-http-fixture-")
        self.root = Path(self.directory.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        run("git", "init", "--quiet", str(self.repo))
        home = self.root / "home"
        (home / ".codex").mkdir(parents=True)
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)  # Core rejects group-writable state, so permissive umasks must not leak in.
        # History stays in the journal unless a test starts the fake API (WorkspaceTests.api).
        self.env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin", "CLOUDROOM_UNPROTECTED_TEST_MODE": "1", "CLOUDROOM_LISTEN": "127.0.0.1:0",
            "CLOUDROOM_TOKEN": "fixture-token-" + "x" * 32, "CLOUDROOM_STATE_DIR": str(self.state),
            "CLOUDROOM_REPOSITORY": str(self.repo), "CLOUDROOM_LOCAL_HISTORY": "1",
            "CLOUDROOM_STORE": "fixture",
            "CLOUDROOM_CODEX_BINARY": str(Path(__file__).resolve()), "CLOUDROOM_ACCOUNT_HOME": str(home),
            "CLOUDROOM_CODEX_HOME": str(home / ".codex"), "CLOUDROOM_MODEL": "fixture",
        }
        self.sequence, self.service = 0, None

    def tearDown(self):
        if self.service:
            self.service.stop()
        self.directory.cleanup()

    def append(self, session, data, native=None):
        self.sequence += 1
        record = {"sequence": self.sequence, "session_id": session, "kind": "text_delta", "data": data}
        if native is not None:
            record["native"] = native
        file = self.state / f"{self.sequence:020}.record"
        file.write_text(json.dumps(record))
        return file

    def start(self):
        self.service = Service(self.env, self.root / "service.log").start()

    def test_codex_login_is_private_idempotent_cancellable_and_verified(self):
        from workspaces import WorkspaceTests
        WorkspaceTests.api(self)
        (self.repo / 'auth-state').write_text('missing')
        self.start()
        api = self.service.request
        api('GET', '/v1/accounts/codex', expected=401, token=None)
        self.assertEqual(api('GET', '/v1/accounts/codex')['state'], 'missing')
        start = {'request_id': 'auth-gated', 'harness': 'codex', 'model': 'fixture'}
        refused = api('POST', '/v1/sessions', start, 409)
        self.assertEqual(refused['code'], 'codex_auth_required')
        self.assertIn('this sandbox has no Codex login. Signed in can mean your computer only. Use Connect in', refused['error'])
        # The website passes only short plain text on to a parent agent (web/lib/remote.ts plainReason).
        self.assertRegex(refused['error'], re.compile(r"^[\w ,;:'.()-]{1,160}$", re.ASCII))
        first = api('POST', '/v1/accounts/codex/login', {'request_id': 'login-one'}, 202)
        self.assertEqual(first['state'], 'waiting')
        self.assertEqual(first['user_code'], 'TEST-1234')
        self.assertEqual(api('POST', '/v1/accounts/codex/login', {'request_id': 'login-one'}, 202), first)
        self.assertEqual(api('POST', '/v1/accounts/codex/cancel', {'request_id': 'stale-login'}, 202), first)
        self.assertEqual((self.repo / 'auth-attempts').read_text().splitlines(), ['login'])
        self.assertEqual(api('POST', '/v1/accounts/codex/cancel', {'request_id': 'login-one'}, 202)['state'], 'missing')
        second = api('POST', '/v1/accounts/codex/login', {'request_id': 'login-two'}, 202)
        self.assertEqual(second['state'], 'waiting')
        (self.repo / 'auth-finish').write_text('success')
        until(lambda: api('GET', '/v1/accounts/codex')['state'] == 'connected', 'verified cloud login', 6)
        self.assertEqual(api('GET', '/v1/accounts/codex')['email'], 'fixture@example.invalid')
        self.assertIsNone(api('GET', '/v1/accounts/codex')['user_code'])
        self.assertEqual(list(self.state.glob('*.record')) + list(self.state.glob('*.wal')), [], 'Login must not create sessions or conversation records')
        for file in self.state.rglob('*.jsonl'):
            self.assertNotIn('TEST-1234', file.read_text())
            self.assertNotIn('PRIVATE-AUTH-ERROR-CANARY', file.read_text())
        sid = api('POST', '/v1/sessions', start, 202)['session_id']
        self.assertEqual(api('POST', '/v1/sessions', start, 202)['session_id'], sid)
        until(lambda: self.service.session(sid)['state'] == 'idle', 'authenticated start', 10)
        prompt = {'request_id': 'once', 'text': 'hello'}
        api('POST', f'/v1/sessions/{sid}/prompts', prompt, 202)
        until(lambda: self.service.session(sid)['receipts']['once']['state'] == 'completed', 'first authenticated task', 10)
        api('POST', f'/v1/sessions/{sid}/prompts', prompt, 202)
        native = self.service.session(sid)['native_id']
        self.assertEqual((self.repo / (native + '.requests')).read_text().splitlines(), ['once'])

    def test_codex_account_failure_and_limits_are_not_confused_with_login(self):
        for mode, expected in [('offline', 'unavailable'), ('unauthorized', 'missing'), ('limited', 'limited'), ('credits', 'connected')]:
            with self.subTest(mode=mode):
                (self.repo / 'auth-state').write_text(mode)
                self.start()
                self.assertEqual(self.service.request('GET', '/v1/accounts/codex')['state'], expected)
                if mode == 'unauthorized':
                    refused = self.service.request('POST', '/v1/sessions', {'request_id': 'rejected', 'harness': 'codex', 'model': 'fixture'}, 409)
                    self.assertEqual(refused['code'], 'codex_auth_required')
                    self.assertIn("OpenAI rejected this sandbox's Codex login", refused['error'])
                if mode == 'offline':
                    self.assertEqual(self.service.request('POST', '/v1/accounts/codex/login', {'request_id': 'must-not-replace'}, 202)['state'], expected)
                    self.assertFalse((self.repo / 'auth-attempts').exists())
                if mode == 'limited':
                    # A limited account may switch to another subscription.
                    self.assertEqual(self.service.request('POST', '/v1/accounts/codex/login', {'request_id': 'switch'}, 202)['state'], 'waiting')
                self.service.stop()
        (self.repo / 'auth-state').write_text('missing')
        self.start()
        self.service.request('POST', '/v1/accounts/codex/login', {'request_id': 'rejected'}, 202)
        (self.repo / 'auth-finish').write_text('failure')
        until(lambda: self.service.request('GET', '/v1/accounts/codex')['state'] == 'error', 'failed login', 6)
        refused = self.service.request('POST', '/v1/sessions', {'request_id': 'failed-login', 'harness': 'codex', 'model': 'fixture'}, 409)
        self.assertIn('a Codex sign-in here failed, or its saved login is invalid', refused['error'])
        self.assertNotIn('PRIVATE-AUTH-ERROR-CANARY', json.dumps(self.service.request('GET', '/v1/accounts/codex')))

    def test_claude_login_check_failures_say_why(self):
        home = Path(self.env['CLOUDROOM_ACCOUNT_HOME'])
        (home / '.claude').mkdir()
        claude = home / '.local/bin/claude'
        claude.parent.mkdir(parents=True)
        claude.write_text('#!/bin/sh\nexit 3\n')
        claude.chmod(0o755)
        self.start()
        # Only Core's own words for the cause, never the CLI's output (#1222).
        for script, cause in [('exit 3', 'exited with an error'), ('echo SECRET-CANARY', 'gave an unreadable answer')]:
            claude.write_text(f'#!/bin/sh\n{script}\n')
            refused = self.service.request('POST', '/v1/sessions', {'request_id': cause.replace(' ', '-'), 'harness': 'claude-code'}, 409)
            self.assertEqual(refused, {'code': 'claude_auth_unavailable', 'error': f'Claude account could not be verified: the Claude CLI {cause}'})
        # A check slower than a start waits keeps going, so a retry during it gets its answer (#3293).
        claude.write_text('#!/bin/sh\nsleep 13\necho \'{"loggedIn":false}\'\nexit 1\n')
        refused = self.service.request('POST', '/v1/sessions', {'request_id': 'slow', 'harness': 'claude-code'}, 409)
        self.assertEqual(refused['error'], 'Claude account could not be verified: the login check timed out')
        refused = self.service.request('POST', '/v1/sessions', {'request_id': 'slow', 'harness': 'claude-code'}, 409)
        self.assertEqual(refused['code'], 'claude_auth_required')

    def test_non_loopback_http_requires_permission_before_storage_or_binding(self):
        binary = BINARY
        remote = ['0.0.0.0:0', '[::]:0', '192.0.2.10:0', '10.0.0.10:0', '[2001:db8::10]:0']
        for listen in remote:
            for permission in [None, '', '0', 'true', '01', ' 1 ', '1']:
                for unprotected in [False, True]:
                    with self.subTest(listen=listen, permission=permission, unprotected=unprotected):
                        env = {**self.env, 'CLOUDROOM_LISTEN': listen}
                        if not unprotected:
                            env.pop('CLOUDROOM_UNPROTECTED_TEST_MODE')
                        if permission is not None:
                            env['CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP'] = permission
                        result = subprocess.run([str(binary)], env=env, capture_output=True, text=True, timeout=5)
                        self.assertNotEqual(result.returncode, 0)
                        expected = ('CLOUDROOM_UNPROTECTED_TEST_MODE requires a loopback listener' if unprotected else
                                    'CLOUDROOM_STORAGE_POLICY is required' if permission == '1' else
                                    'CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP=1')
                        self.assertIn(expected, result.stderr)
                        self.assertNotIn('Cloudroom listening on ', result.stderr)
                        self.assertNotIn(env['CLOUDROOM_TOKEN'], result.stderr)
        self.assertEqual(list(self.state.iterdir()), [])

    def test_loopback_http_needs_no_permission_and_remains_authenticated(self):
        for listen in ['127.0.0.1:0', '[::1]:0']:
            with self.subTest(listen=listen):
                self.env['CLOUDROOM_LISTEN'] = listen
                self.start()
                try:
                    self.service.request('GET', '/v1/health', expected=401, token=None)
                    self.service.request('GET', '/v1/health')
                finally:
                    self.service.stop()

    def test_harness_stderr_is_bounded_local_only_for_start_resume_and_discovery(self):
        marker = 'SYNTHETIC_PRIVATE_STDERR_CREDENTIAL_7f54dcb2'
        binary = self.root / 'stderr-harness'
        binary.write_text('#!/usr/bin/env python3\nimport os, sys\n'
                          'if "--version" in sys.argv:\n print("0.85.1"); sys.exit(0)\n'
                          'payload = b"x" * (4 * 1024 * 1024) + b"\\xff\\x00" + '
                          + repr(marker.encode()) + '\n'
                          'while payload:\n n = os.write(2, payload); payload = payload[n:]\n'
                          'os._exit(42)\n')
        binary.chmod(0o700)
        self.env['CLOUDROOM_CODEX_BINARY'] = str(binary)
        pi_home = self.root / 'home/.pi'; pi_home.mkdir()
        self.env.update(CLOUDROOM_PI_BINARY=str(binary), CLOUDROOM_PI_HOME=str(pi_home),
                        CLOUDROOM_PI_PROVIDER='fixture')
        native = Path(self.env['CLOUDROOM_CODEX_HOME']) / 'sessions/resumed.jsonl'
        native.parent.mkdir(); native.write_text('{"fixture":"seed"}\n')
        seeds = [('codex', 'receipt', {'request_id':'codex','command':'start','input':{},'state':'accepted'}),
                 ('pi', 'receipt', {'request_id':'pi','command':'start','input':{'harness':'pi'},'state':'accepted'}),
                 ('resumed', 'receipt', {'request_id':'resumed','command':'start','input':{},'state':'completed'}),
                 ('resumed', 'native_identity', {'id':'resumed','path':str(native)}),
                 ('resumed', 'state', {'state':'idle'})]
        for seq, (sid, kind, data) in enumerate(seeds, 1):
            (self.state / f'{seq:020}.record').write_text(json.dumps(
                {'sequence':seq,'session_id':sid,'kind':kind,'data':data}))
        self.start()
        until(lambda: all(self.service.session(s)['state'] in ['failed','process_lost']
                          for s in ['codex','pi','resumed']), 'failed harnesses', 15)
        capabilities = self.service.request('GET', '/v1/capabilities')
        self.assertIsNone(next(h for h in capabilities['harnesses'] if h['id']=='codex')['models'])
        private = self.state / 'harness-diagnostics'
        def captures():
            try:
                return [json.loads(line) for p in private.glob('stderr*.jsonl') for line in p.read_text().splitlines()]
            except (FileNotFoundError, json.JSONDecodeError):
                return []
        until(lambda: len(captures()) == 4, 'protected stderr captures', 15)
        captured = captures()
        self.assertEqual({r['session_id'] for r in captured}, {'codex','pi','resumed',None})
        for r in captured:
            self.assertEqual(r['exit_code'], 42)
            self.assertTrue(r['stderr_complete'] and r['stderr_truncated'])
            self.assertEqual(r['stderr_bytes'], 4 * 1024 * 1024 + 2 + len(marker))
            self.assertTrue(r['stderr'].endswith('\ufffd\x00' + marker))
            self.assertEqual(len(r['stderr']), 16 * 1024)
        responses = [capabilities, self.service.request('GET', '/v1/dashboard')]
        for sid in ['codex','pi','resumed']:
            responses.append(self.service.session(sid))
            records = self.service.records(sid); responses.append(records)
            capture = next(r for r in captured if r['session_id'] == sid)
            diagnostic_id = f'{capture["run_id"]}-{capture["sequence"]}'
            self.assertTrue(any(r['data'].get('diagnostic_id') == diagnostic_id for r in records))
            connection, stream = self.service.stream(sid)
            try:
                responses.extend(next_event(stream) for _ in records)
            finally:
                stream.close(); connection.close()
            # Crash stderr tails are shown to the session owner (ADR 0123), bounded to 2000 bytes.
            tails = [r['data']['stderr'] for r in records if r['data'].get('stderr')]
            self.assertTrue(tails and tails[-1].endswith(marker) and len(tails[-1]) <= 2000)
        self.assertNotIn(marker, json.dumps(responses[:2]))
        self.service.request('GET', '/v1/health')
        self.service.stop()
        self.assertEqual(private.stat().st_mode & 0o777, 0o700)
        for path in private.glob('*.jsonl'):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertLessEqual(path.stat().st_size, 1024 * 1024)
        for path in [*self.state.glob('diagnostics*.jsonl'), self.root / 'service.log']:
            self.assertNotIn(marker, path.read_text())
        before = {p.name:p.read_bytes() for p in private.glob('*.jsonl')}
        private.chmod(0o755)  # An unsafe sink must lose diagnostics, not stop execution or leak text.
        try:
            self.start()
            self.service.request('GET', '/v1/capabilities')
            until(lambda: 'private harness diagnostic write failed' in (self.root / 'service.log').read_text(),
                  'rejected unsafe diagnostic sink', 15)
            self.service.request('GET', '/v1/health')
            self.assertEqual(before, {p.name:p.read_bytes() for p in private.glob('*.jsonl')})
            self.assertNotIn(marker, (self.root / 'service.log').read_text())
        finally:
            self.service.stop()
            private.chmod(0o700)

    @unittest.skipUnless(sys.platform == "linux", "checks child processes via /proc")
    def test_idle_codex_waits_for_the_rollout_without_spawning_file_helpers(self):
        from core_e2e import descendants
        self.start()
        self.service.request("POST", "/v1/sessions", {"request_id": "new", "harness": "codex", "model": "late-rollout"}, 202)
        session = lambda: self.service.session("cr_new")
        until(lambda: session()["state"] == "idle", "idle Codex", 10)
        pid = self.service.process.pid
        time.sleep(.5)  # Allow the first open attempt.
        initial = descendants(pid)
        end = time.monotonic() + 0.8  # Three 250 ms capture ticks.
        while time.monotonic() < end:
            self.assertFalse(descendants(pid).keys() - initial.keys(), "idle poll spawned a helper")
            time.sleep(.01)
        line = '{"fixture":"late"}\n'
        Path(session()["native_path"]).write_text(line)
        until(lambda: session()["native_offset"] == len(line), "late rollout captured", 5)

    def test_failed_model_discovery_does_not_block_an_explicit_model(self):
        (self.repo / 'models-fail').write_text('reject')
        self.start()
        self.service.request('POST', '/v1/sessions', {'request_id': 'new', 'harness': 'codex', 'model': 'unlisted', 'reasoning': 'high'}, 202)
        until(lambda: self.service.session('cr_new')['state'] == 'idle', 'unlisted model', 10)
        self.assertEqual(self.service.session('cr_new')['receipts']['new']['model'], 'unlisted')

    def test_capabilities_caches_models_and_failures_and_refreshes_on_login_change(self):
        (self.repo / 'count-model-list').touch()
        self.start()
        calls = lambda: len((self.repo / 'model-list-calls').read_text().splitlines()) if (self.repo / 'model-list-calls').exists() else 0
        codex_models = lambda: next(h for h in self.service.request('GET', '/v1/capabilities')['harnesses'] if h['id'] == 'codex')['models']

        # ?models=false returns capability flags without probing model catalogs.
        fast = self.service.request('GET', '/v1/capabilities?models=false')
        self.assertEqual(calls(), 0)
        self.assertNotIn('models', next(h for h in fast['harnesses'] if h['id'] == 'codex'))

        # Consecutive /v1/capabilities calls hit the cache.
        self.assertTrue(codex_models())
        self.assertTrue(codex_models())
        self.assertEqual(calls(), 1)

        # Explicit login switch forces a fresh probe.
        self.service.request('POST', '/v1/accounts/codex/switched', {})
        self.assertTrue(codex_models())
        self.assertEqual(calls(), 2)

        # Writing the login file outside Core invalidates via fingerprint.
        (Path(self.env['CLOUDROOM_CODEX_HOME']) / 'auth.json').write_text('{"tokens":{}}')
        self.assertTrue(codex_models())
        self.assertEqual(calls(), 3)

        # Failures are cached for /v1/capabilities polling...
        (self.repo / 'models-fail').write_text('reject')
        self.service.request('POST', '/v1/accounts/codex/switched', {})
        self.assertIsNone(codex_models())
        self.assertIsNone(codex_models())
        self.assertEqual(calls(), 4)

        # ...and an explicit session start needs no model probe (an exact ID; a bare family name like `fixture` is resolved).
        (self.repo / 'models-fail').unlink()
        self.assertIsNone(codex_models())
        self.assertEqual(calls(), 4)
        self.service.request('POST', '/v1/sessions', {'request_id': 'after-fail', 'harness': 'codex', 'model': 'fixture-exact', 'reasoning': 'high'}, 202)
        self.assertEqual(calls(), 4)

    def test_opencode_model_list_uses_standalone_from_2_0_27(self):
        home = self.root / "home"
        (home / ".local/share/opencode").mkdir(parents=True)
        cli = home / ".local/bin/opencode"
        cli.parent.mkdir()
        cli.write_text("""#!/bin/sh
case "$*" in
  --version) echo "$VERSION" ;;
  models) echo old/model ;;
  "models --standalone") echo new/model ;;
  *) exit 1 ;;
esac
""")
        cli.chmod(0o700)
        self.start()
        for version, expected in [
            ("1.19.6", "old/model"), ("opencode v2.0.22", "old/model"),
            ("opencode v2.0.26", "old/model"), ("opencode v2.0.27", "new/model"),
            ("opencode v2.5.0", "new/model"), ("unknown", None),
        ]:
            (self.state / "environment").write_text(f"VERSION={version}\n")
            data = self.service.request("GET", "/v1/capabilities?harness=opencode")
            models = next(h for h in data["harnesses"] if h["id"] == "opencode")["models"]
            self.assertEqual(models and models[0]["model"], expected, version)

    def test_restart_limits_concurrent_startup_not_loaded_sessions(self):
        total = (os.cpu_count() or 1) + 2
        directory = Path(self.env['CLOUDROOM_CODEX_HOME'])/'sessions'; directory.mkdir()
        sequence = 0
        for i in range(total):
            native = 'batch-'+str(i); path = directory/(native+'.jsonl'); path.write_text('{"fixture":"seed"}\n')
            for kind,data in [('receipt',{'request_id':native,'command':'start','input':{},'state':'completed'}),
                              ('native_identity',{'id':native,'path':str(path)}),('state',{'state':'idle'})]:
                sequence += 1
                (self.state/f'{sequence:020}.record').write_text(json.dumps({'sequence':sequence,'session_id':'cr_'+native,'kind':kind,'data':data}))
        (self.repo/'hold-resume').touch(); self.start()
        try:
            until(lambda:list(self.repo.glob('batch-*.resume-ready')),'first restore batch',8)
            time.sleep(2)
            waiting = len(list(self.repo.glob('batch-*.resume-ready')))
            self.assertLessEqual(waiting,max(1,(os.cpu_count() or 1)//2))
            self.assertLess(waiting,total)
        finally: (self.repo/'release-resume').touch()
        until(lambda:all(self.service.session('cr_batch-'+str(i))['state']=='idle' for i in range(total)),'all sessions restored',30)
        self.assertEqual(len(list(self.repo.glob('batch-*.resume-ready'))),total)
        for i in range(total): self.assertEqual(self.service.session('cr_batch-'+str(i))['native_id'],'batch-'+str(i))
        self.service.stop()
        (self.repo/'release-resume').unlink()
        for path in self.repo.glob('batch-*.resume-ready'): path.unlink()
        self.start()
        until(lambda:list(self.repo.glob('batch-*.resume-ready')),'restart during recovery',8)
        self.service.stop()
        (self.repo/'release-resume').touch(); self.start()
        until(lambda:all(self.service.session('cr_batch-'+str(i))['state']=='idle' for i in range(total)),'interrupted recovery is resumable',30)

    def test_completed_http_requests_release_gateway_connections(self):
        import http.client
        self.append('saved', {'text': 'fixture'})
        self.start()
        connections = []
        try:
            for _ in range(12):
                connection = http.client.HTTPConnection(self.service.address, timeout=5)
                connections.append(connection)
                connection.request('GET', '/v1/health', headers={'Authorization': 'Bearer ' + self.env['CLOUDROOM_TOKEN'], 'Connection': 'keep-alive'})
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                response.read()
                self.assertTrue(response.will_close, 'Completed proxy requests must not occupy core descriptors indefinitely')
                self.assertIsNone(connection.sock)
            stream = http.client.HTTPConnection(self.service.address, timeout=5)
            connections.append(stream)
            stream.request('GET', '/v1/sessions/saved/stream', headers={'Authorization': 'Bearer ' + self.env['CLOUDROOM_TOKEN']})
            response = stream.getresponse()
            self.assertEqual(response.status, 200)
            self.assertTrue(response.getheader('Content-Type').startswith('text/event-stream'))
            self.assertFalse(response.will_close)
            self.assertTrue(response.readline())
            response.close()
        finally:
            for connection in connections:
                connection.close()

    def test_session_workspace_reports_live_cloud_checkout(self):
        run("git", "-C", str(self.repo), "symbolic-ref", "HEAD", "refs/heads/cloud-branch")
        (self.state / "00000000000000000001.record").write_text(json.dumps({
            "sequence": 1, "session_id": "cr_checkout", "kind": "receipt",
            "data": {"request_id": "checkout", "command": "start", "input": {}, "state": "completed",
                     "workspace": {"id": "checkout", "path": str(self.repo)}}}))
        self.start()
        path = "/v1/sessions/cr_checkout/workspace"
        self.service.request("GET", path, expected=401, token=None)
        workspace = self.service.request("GET", path)
        assert workspace == {"path": str(self.repo), "branch": "cloud-branch", "head": None}
        run("git", "-C", str(self.repo), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-m", "fixture")
        workspace = self.service.request("GET", path)
        assert workspace["branch"] == "cloud-branch" and len(workspace["head"]) == 40
        run("git", "-C", str(self.repo), "checkout", "--detach")
        detached = self.service.request("GET", path)
        assert detached["branch"] is None and detached["head"] == workspace["head"]
        run("git", "-C", str(self.repo), "checkout", "-b", "changed-in-cloud")
        assert self.service.request("GET", path)["branch"] == "changed-in-cloud"
        shutil.rmtree(self.repo / ".git")
        assert self.service.request("GET", path) == {"path": str(self.repo), "branch": None, "head": None}

    def test_core_boots_before_agent_setup(self):
        for key in ['CLOUDROOM_CODEX_BINARY', 'CLOUDROOM_CODEX_HOME', 'CLOUDROOM_MODEL', 'CLOUDROOM_REPOSITORY']:
            self.env.pop(key)
        self.start()
        data = self.service.request('GET', '/v1/dashboard')
        self.assertFalse(data['runtime']['configured'])
        self.assertEqual(data['sessions'], [])
        self.service.request('GET', '/v1/ready', expected=401, token=None)
        # Ready means Core can record: saved history catches up on its own.
        self.assertTrue(self.service.request('GET', '/v1/ready')['ready'])
        error = self.service.request('POST', '/v1/sessions', {'request_id': 'not-configured'}, 409)
        self.assertIn('setup is incomplete', error['error'])

    def test_dashboard_is_authenticated_bounded_and_contains_only_summaries(self):
        for n in range(1001):
            record = {"sequence": n + 1, "session_id": f"session-{n}", "kind": "state",
                      "data": {"state": "closed", "secret": "SECRET-CANARY"}, "native": "PRIVATE-TRANSCRIPT"}
            (self.state / f"{n + 1:020}.record").write_text(json.dumps(record))
        self.start()
        self.service.request("GET", "/v1/dashboard", expected=401, token=None)
        self.service.request("GET", "/v1/dashboard", expected=401, token="wrong")
        data = self.service.request("GET", "/v1/dashboard")
        self.assertEqual(data["storage"], self.service.request("GET", "/v1/health")["storage"])
        self.assertFalse(data["storage"]["enabled"])
        for key in ["workspace_available_bytes", "history_available_bytes", "workspace_total_bytes", "history_total_bytes", "sampled_at"]:
            self.assertIsNone(data["storage"][key])
        self.assertEqual(data["sessionCount"], 1001)
        self.assertEqual(data["mac"], {"waiting": 0})  # No `mac run` is waiting on the user's Mac.
        self.assertEqual(len(data["sessions"]), 1000)
        self.assertEqual(data["sessions"][0]["id"], "session-1000")
        self.assertEqual(data["sessions"][0]["state"], "stopped")
        self.assertIsNone(data["sessions"][0]["lastActivity"])
        self.assertIsNone(data["sessions"][0]["model"])
        self.assertEqual(data["capabilities"], {"settings": True, "updates": False})
        self.assertTrue(self.service.request("GET", "/v1/settings")["autoSync"])
        self.assertEqual(data["appConnectivity"], "unknown")
        self.assertEqual(data["onboarding"], {"localConnected": None, "offlineTaskVerified": None})
        for secret in ["SECRET-CANARY", "PRIVATE-TRANSCRIPT", str(self.root), self.env["CLOUDROOM_TOKEN"], "receipts", "native_path"]:
            self.assertNotIn(secret, json.dumps(data))
        self.service.request("GET", "/v1/sessions", expected=401, token="wrong")
        listed = self.service.request("GET", "/v1/sessions")
        self.assertEqual((listed["total"], len(listed["sessions"])), (1001, 1000))
        self.assertEqual({k: listed["sessions"][0][k] for k in ("session_id", "state", "queued")},
                         {"session_id": "session-1000", "state": "closed", "queued": 0})
        self.assertNotIn("SECRET-CANARY", json.dumps(listed))
        self.assertNotIn("PRIVATE-TRANSCRIPT", json.dumps(listed))
        until(lambda: self.service.request("GET", "/v1/dashboard")["sampledAt"] is not None, "resource sampling", 15)
        sampled = self.service.request("GET", "/v1/dashboard")
        self.assertLessEqual(sampled["sampledAt"], int(time.time() * 1000))
        self.assertTrue(all(v is None or 0 <= v <= 100 for v in sampled["resources"].values()))

    def test_replay_does_not_read_other_sessions(self):
        self.append("a", {"delta": "first"})
        other = self.append("b", {"delta": "unrelated"})
        self.append("a", {"delta": "last"})
        self.start()
        # A damaged unrelated file must not be opened to answer session A's read.
        other.write_text("unreadable unrelated history")
        records = self.service.records("a")
        self.assertEqual([r["data"]["delta"] for r in records if r["kind"] == "text_delta"], ["first", "last"])

    def test_compact_storage_sends_the_codex_frame_once(self):
        # Clients read the original frame from `native`; core no longer adds a copy of its params as `data.value`.
        params = {"threadId": "native", "itemId": "text", "delta": "hello"}
        raw = json.dumps({"method": "item/agentMessage/delta", "params": params}) + "\n"
        self.append("a", {"method": "item/agentMessage/delta", "delta": "hello"}, raw)
        self.start()
        record = self.service.records("a")[0]
        self.assertNotIn("value", record["data"])
        self.assertEqual(record["native"], raw)

    def test_slow_stream_cannot_hold_shutdown(self):
        for _ in range(64):
            self.append("a", {"delta": "x" * (128 * 1024)})
        self.start()
        host, port = self.service.address.rsplit(":", 1)
        client = socket.create_connection((host, int(port)))
        client.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024)
        client.sendall(("GET /v1/sessions/a/stream HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer "
                        + self.env["CLOUDROOM_TOKEN"] + "\r\n\r\n").encode())
        try:
            self.assertIn(b"200", client.recv(256))
            time.sleep(.2)
            self.service.process.send_signal(signal.SIGTERM)
            self.service.process.wait(timeout=7)
            self.assertEqual(self.service.process.returncode, 0)
        finally:
            client.close()


class RecoveryTests(unittest.TestCase):
    """Actual Rust HTTP service; only Codex and the crash-boundary journal are fixtures."""
    setUp, tearDown, start = ReplayTests.setUp, ReplayTests.tearDown, ReplayTests.start
    def seed(self, extra=()):
        native = "recovery-native"
        path = Path(self.env["CLOUDROOM_CODEX_HOME"]) / "sessions" / (native + ".jsonl")
        path.parent.mkdir(); path.write_text('{"fixture":"seed"}\n')
        records = [("receipt", {"request_id": "seed", "command": "start", "input": {}, "state": "completed"}),
                   ("native_identity", {"id": native, "path": str(path)}), ("state", {"state": "idle"}), *extra]
        for n, (kind, data) in enumerate(records, 1):
            (self.state / f"{n:020}.record").write_text(json.dumps({"sequence": n, "session_id": "cr_seed", "kind": kind, "data": data}))
        self.native = native

    def prompt(self, key, text):
        return self.service.request("POST", "/v1/sessions/cr_seed/prompts", {"request_id": key, "text": text}, 202)

    def status(self):
        return self.service.session("cr_seed")

    def wait(self, check, label):
        return until(check, label, 6)

    def ready(self):
        self.wait(lambda: self.status()["state"] == "idle", "resumed idle session")
        self.assertEqual(self.status()["native_id"], self.native)

    def test_cloud_switch_distinguishes_failed_start_from_busy_thread(self):
        from workspaces import WorkspaceTests
        WorkspaceTests.api(self).row_session = "cr_seed"
        self.seed(); self.start(); self.ready()
        def switch(key):
            return self.service.request("POST", "/v1/sessions", {
                "request_id": key, "continue_from": "cr_seed", "harness": "codex", "model": "start-fails",
            }, 409)["error"]
        failed = switch("failed")
        self.assertNotIn("protected local harness diagnostics", failed)
        self.assertIn("Try again or choose another agent", failed)
        self.prompt("slow", "delay")
        self.wait(lambda: self.status()["current_request"] == "slow", "turn running")
        self.assertIn("wait until the agent and its queued messages finish", switch("busy"))
        (self.repo / "release").touch()

    def test_a_switch_continues_the_conversation_once_and_a_move_freezes_the_thread(self):
        # #237: any computer switches through Core, which hands the website the new session before closing the old one.
        from fake_api import FakeApi
        api = FakeApi(self.env["CLOUDROOM_TOKEN"], self.env["CLOUDROOM_STORE"])
        try:
            self.env.pop("CLOUDROOM_LOCAL_HISTORY", None); self.env.update(api.env())
            api.row_session = "cr_seed"
            self.seed(); self.start(); self.ready()
            self.prompt("app_0123456789ab_first", "hello")
            self.wait(lambda: self.status()["receipts"]["app_0123456789ab_first"]["state"] == "completed", "first turn")
            # Queued while a turn runs: one edited, one cancelled. The new agent gets the conversation as it stands.
            self.prompt("app_0123456789ab_slow", "delay")
            self.wait(lambda: self.status()["current_request"] == "app_0123456789ab_slow", "slow turn running")
            self.prompt("app_0123456789ab_edited", "original words")
            self.prompt("app_0123456789ab_dropped", "cancelled words")
            self.prompt("app_0123456789ab_follow", "follow words")
            self.service.request("POST", "/v1/sessions/cr_seed/edit", {"request_id": "e1", "target_request_id": "app_0123456789ab_edited", "expected_revision": 1, "text": "edited words"}, 202)
            self.service.request("POST", "/v1/sessions/cr_seed/cancel", {"request_id": "c0", "target_request_id": "app_0123456789ab_dropped"}, 202)
            (self.repo / "release").touch()
            self.wait(lambda: self.status()["state"] == "idle" and not self.status()["queue"], "queue done")
            (self.repo / "release").unlink()
            # The user's rename stays in Core, and is never sent to the website as the agent's.
            self.service.request("POST", "/v1/sessions/cr_seed/title", {"request_id": "t1", "title": "Renamed 🚀"})
            self.assertEqual(self.status()["title"], "Renamed 🚀")
            # A Teleport's freeze holds every other client's change; a close needs the freeze that is still held.
            self.service.request("POST", "/v1/sessions/cr_seed/freeze", {"request_id": "move1"})
            self.assertEqual(self.service.request("POST", "/v1/sessions/cr_seed/prompts", {"request_id": "other", "text": "hi"}, 409)["code"], "moving")
            self.service.request("POST", "/v1/sessions/cr_seed/freeze", {"request_id": "move2"}, 409)
            self.service.request("POST", "/v1/sessions/cr_seed/close", {"request_id": "c1", "freeze": "move2"}, 409)
            self.service.request("POST", "/v1/sessions/cr_seed/freeze", {"request_id": "move1", "release": True})
            # The switch: the website takes it, the old session closes, the new one has the history and its note.
            # The app names the thread's IDs, here for a session that started without them (#199).
            answer = self.service.request("POST", "/v1/sessions", {"request_id": "next", "continue_from": "cr_seed", "harness": "codex", "thread_id": "thr_fixture", "project_id": "proj_a"}, 202)
            self.assertEqual((answer["session_id"], answer["pending"]), ("cr_next", False))
            self.assertEqual([t["continue"]["session"] for t in api.threads if "continue" in t], ["cr_next"])
            self.wait(lambda: self.status()["state"] == "closed", "old session closed")
            new = self.service.session("cr_next")
            self.assertEqual(new["last_app_prompt"]["request_id"], "app_0123456789ab_follow")
            # In the order it ran, each reply after its own prompt; the edit in its latest words, the cancelled one gone.
            history = Path(new["continued"]["history"]).read_text()
            turns = [block.strip() for block in history.split("## ")[1:]]
            self.assertEqual(turns, ["You\n\nhello", "Agent\n\nhello", "You\n\ndelay", "Agent\n\nhello", "You\n\nedited words", "Agent\n\nhello",
                                     "You\n\nfollow words", "Agent\n\nhello"])
            self.assertEqual([t for t in api.threads if "title" in t], [])
            # The same switch again (its answer lost) is the same success; another from the closed session is refused.
            self.assertFalse(self.service.request("POST", "/v1/sessions", {"request_id": "next", "continue_from": "cr_seed", "harness": "codex"}, 202)["pending"])
            self.service.request("POST", "/v1/sessions/cr_next/prompts", {"request_id": "app_0123456789ab_two", "text": "go on"}, 202)
            self.wait(lambda: self.service.session("cr_next")["receipts"]["app_0123456789ab_two"]["state"] == "completed", "second turn")
            native = Path(self.service.session("cr_next")["native_path"]).read_text()
            self.assertIn("<cloudroom_custom_instructions>", native); self.assertIn("conversation-history.md", native)
            # A Stop held for an earlier turn leaves a newer one running.
            self.service.request("POST", "/v1/sessions/cr_next/prompts", {"request_id": "app_0123456789ab_three", "text": "delay"}, 202)
            self.wait(lambda: self.service.session("cr_next")["current_request"] == "app_0123456789ab_three", "third turn running")
            held = self.service.request("POST", "/v1/sessions/cr_next/stop", {"request_id": "held", "after": "app_0123456789ab_two"}, 202)
            self.assertEqual(held["receipt"]["state"], "ignored")
            (self.repo / "release").touch()
            self.wait(lambda: self.service.session("cr_next")["state"] == "idle", "third turn done")
            # A history that can't be copied stops the switch, and the new session is closed once it can be.
            (self.repo / ".cloudroom" / "attachments").mkdir(parents=True, exist_ok=True)
            (self.repo / ".cloudroom" / "attachments" / "copyfail").write_text("in the way")
            self.service.request("POST", "/v1/sessions", {"request_id": "copyfail", "continue_from": "cr_next", "harness": "codex"}, 409)
            self.wait(lambda: self.service.session("cr_copyfail")["state"] == "closed", "candidate closed after a failed copy")
            self.assertIsNone(self.service.session("cr_next").get("continuing"))
            # An agent that fails to start says why, as one line; the thread stays as it was (#1802).
            refused = self.service.request("POST", "/v1/sessions", {"request_id": "startfail", "continue_from": "cr_next", "harness": "codex", "model": "start-fails", "reasoning": "high"}, 409)
            self.assertRegex(refused["error"], r"^the new agent couldn't start in Cloud, so this thread wasn't changed: Harness initialization failed\b.*start-fails is unavailable sign in again")
            self.assertIsNone(self.service.session("cr_next").get("continuing"))
            # Two switches in a row: the note's inline tail stays within its 8 KB, the file keeps the long message.
            self.service.request("POST", "/v1/sessions/cr_next/prompts", {"request_id": "app_0123456789ab_long", "text": "y" * 12000}, 202)
            self.wait(lambda: self.service.session("cr_next")["receipts"]["app_0123456789ab_long"]["state"] == "completed", "long turn")
            # #1579: a child's report the website retries after its answer was lost goes to the thread's session now.
            report = {"request_id": "n_kid", "action": "report", "child": "thr_kid", "state": "completed", "reply": "done"}
            self.service.request("POST", "/v1/sessions/cr_next/relay", report)
            self.wait(lambda: self.service.session("cr_next")["receipts"].get("n_kid", {}).get("state") == "completed", "report")
            # A relayed tell whose turn a crash cut off may have run, so its retry never runs again, there or later.
            tell = {"request_id": "t_cut", "action": "tell", "text": "crash"}
            self.service.request("POST", "/v1/sessions/cr_next/relay", tell)
            self.wait(lambda: (self.repo / "crash-ready").exists(), "crash gate")
            (self.repo / "release-crash").touch()
            cut = lambda s: s["state"] == "idle" and s["receipts"]["t_cut"]["state"] == "unknown_after_restart"
            self.wait(lambda: cut(self.service.session("cr_next")), "cut tell")
            (self.repo / "release-crash").unlink(); (self.repo / "crash-ready").unlink()
            # An agent switch keeps the thread's IDs; a project move takes the destination project's (#199).
            for source, target, move in [("cr_next", "tail1", {}), ("cr_tail1", "tail2", {"workspace": "proj_b", "project_id": "proj_b"})]:
                api.row_session = source
                self.service.request("POST", "/v1/sessions", {"request_id": target, "continue_from": source, "harness": "codex", **move}, 202)
            # Two switches later, that session has it from the one it continued, so the retry doesn't run it again.
            for retry in [report, tell]:
                self.assertTrue(self.service.request("POST", "/v1/sessions/cr_tail2/relay", retry)["repeat"])
                self.assertNotIn(retry["request_id"], self.service.session("cr_tail2")["receipts"])
            self.assertNotIn("thr_kid", self.service.session("cr_tail2").get("child_states", {}))
            ids = lambda s: [self.service.session("cr_" + s)["receipts"][s]["input"].get(k) for k in ("thread_id", "project_id")]
            self.assertEqual([ids("next"), ids("tail1"), ids("tail2")], [["thr_fixture", "proj_a"], ["thr_fixture", "proj_a"], ["thr_fixture", "proj_b"]])
            note = (self.state / "notes" / "cr_tail2").read_text()
            self.assertLess(len(note), 8000 + 1000)
            self.assertIn("y" * 12000, Path(self.service.session("cr_tail2")["continued"]["history"]).read_text())
            # A website that refuses (the thread moved to a third session meanwhile) keeps the old session.
            api.row_session = "cr_elsewhere"
            self.service.request("POST", "/v1/sessions", {"request_id": "third", "continue_from": "cr_tail2", "harness": "codex"}, 409)
            self.wait(lambda: self.service.session("cr_third")["state"] == "closed", "refused candidate closed")
            # A relayed archive (a parent archiving this thread through the website) reaches the website, with this wake.
            api.row_session = "cr_tail2"
            self.service.request("POST", "/v1/sessions/cr_tail2/relay", {"request_id": "parentarchive", "action": "archive"})
            wake = __import__("hashlib").sha256(self.env["CLOUDROOM_TOKEN"].encode()).hexdigest()[:16]
            self.wait(lambda: any(t.get("archived") and t["session"] == "cr_tail2" and t["wake"] == wake for t in api.threads), "relayed archive reported")
            # The user restores it while its sandbox sleeps, which its Core never hears; a later wake's relayed archive
            # still reaches the website, not only an "archived" answer (#1634).
            self.service.stop()
            self.env["CLOUDROOM_TOKEN"] = api.token = "fixture-token-" + "z" * 32
            self.start()
            self.service.request("POST", "/v1/sessions/cr_tail2/relay", {"request_id": "parentarchive2", "action": "archive"})
            wake = __import__("hashlib").sha256(self.env["CLOUDROOM_TOKEN"].encode()).hexdigest()[:16]
            self.wait(lambda: any(t.get("archived") and t["session"] == "cr_tail2" and t["wake"] == wake for t in api.threads), "archive after a restore reported")
        finally:
            api.close()

    def test_a_switch_the_website_took_survives_a_restart_before_its_answer(self):
        # #237: the website took the new session but Core never heard; after a restart Core asks again and keeps it.
        from fake_api import FakeApi
        api = FakeApi(self.env["CLOUDROOM_TOKEN"], self.env["CLOUDROOM_STORE"])
        try:
            self.env.pop("CLOUDROOM_LOCAL_HISTORY", None); self.env.update(api.env())
            api.row_session, api.lose_continue = "cr_seed", True
            self.seed(); self.start(); self.ready()
            self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id": "stop"}, 202)
            threading.Thread(target=lambda: self.service.request("POST", "/v1/sessions", {"request_id": "next", "continue_from": "cr_seed", "harness": "codex"}, None), daemon=True).start()
            self.wait(lambda: api.row_session == "cr_next", "website took the switch")
            # #4118: stopped from its start, before the website heard of it; the user's Resume there beats the late answer.
            self.assertTrue(self.service.session("cr_next")["queue_paused"])
            self.service.request("POST", "/v1/sessions/cr_next/resume", {"request_id": "resume"}, 202)
            self.service.stop(crash=True)
            api.lose_continue = False
            self.start()
            self.wait(lambda: self.status()["state"] == "closed", "old session closed after the restart")
            self.assertNotIn(self.service.session("cr_next")["state"], ("closed", "closing"))
            self.assertFalse(self.service.session("cr_next")["queue_paused"])
            self.assertIsNone(self.status().get("continuing"))
            # A user's restore of a session is its own record kind: apps before #237 archive on any `archive` record.
            self.service.request("POST", "/v1/sessions/cr_next/archive", {"request_id": "ua", "archived": False})
            records = self.service.records("cr_next")
            # Not always the last record: the session can still be starting, which adds a `state` after it.
            self.assertEqual([r["kind"] for r in records if "archive" in r["kind"]], ["unarchive"])
        finally:
            api.close()

    def test_a_loop_run_sends_what_its_own_turn_used(self):
        # ADR 20261111-222523: only a loop run's own turn, and nothing when unsure.
        from fake_api import FakeApi
        api = FakeApi(self.env["CLOUDROOM_TOKEN"], self.env["CLOUDROOM_STORE"])
        try:
            self.env.pop("CLOUDROOM_LOCAL_HISTORY", None); self.env.update(api.env())
            self.seed(); self.start(); self.ready()
            sent = lambda: [a for a in api.automations if a.get("action") == "tokens"]
            done = lambda key: self.wait(lambda: self.status()["receipts"][key]["state"] == "completed", key + " completed")
            run = lambda n: "auto_" + "ab" * 16 + f"_{n}"
            # A person's turn reports nothing; the loop run after it reports only its own turn.
            self.prompt("p1", "spend"); done("p1")
            self.prompt(run(1), "spend"); done(run(1))
            self.wait(lambda: len(sent()) == 1, "tokens sent")
            self.assertEqual(sent()[0], {"action": "tokens", "request": run(1), "session": "cr_seed", "tokens": {
                "harness": "codex", "model": sent()[0]["tokens"]["model"], "completed": True, "input": 600, "output": 50, "cacheRead": 400, "cacheWrite": 0}})
            # A fresh thread's prompt adds _p. A run that spent nothing, or a name that only looks like a run, sends nothing.
            self.prompt(run(2) + "_p", "spend"); done(run(2) + "_p")
            self.wait(lambda: len(sent()) == 2, "second tokens sent")
            self.assertEqual(sent()[1]["request"], run(2) + "_p")
            self.prompt(run(3), "hello"); done(run(3))
            self.prompt("auto_nothex_4", "spend"); done("auto_nothex_4")
            # A prompt queued behind a loop run starts at once, so that run sends nothing rather than a blurred count.
            (self.repo / "release").unlink(missing_ok=True)
            self.prompt(run(5), "delay spend")
            self.wait(lambda: self.status()["current_request"] == run(5), "loop run running")
            self.prompt("p6", "spend")
            (self.repo / "release").touch()
            done(run(5)); done("p6"); time.sleep(.5)
            self.assertEqual(len(sent()), 2)
        finally:
            api.close()

    def test_settings_leave_out_the_growing_history(self):
        self.seed(extra=[("receipt", {"request_id": f"p{n}", "command": "prompt", "input": {"text": "x" * 1000}, "state": "completed"}) for n in range(50)])
        self.start(); self.ready()
        settings = self.service.request("GET", "/v1/sessions/cr_seed/settings")["session"]
        self.assertEqual(settings["harness"], self.status()["harness"])
        self.assertEqual(list(settings["receipts"]), ["seed"])
        self.assertEqual(settings["receipts"]["seed"]["command"], "start")
        self.assertFalse(settings["archived"])

    def test_a_limit_ends_once_newer_queued_work_runs(self):
        # The limit lands after newer work was queued behind its turn. Once that work runs, the earlier limit must
        # neither keep a resume loop nor let one queue an unsolicited "keep working", while it runs or after.
        from fake_api import FakeApi
        api = FakeApi(self.env["CLOUDROOM_TOKEN"], self.env["CLOUDROOM_STORE"])
        try:
            self.env.pop("CLOUDROOM_LOCAL_HISTORY", None); self.env.update(api.env())
            self.seed(); self.start(); self.ready()
            loop = "00000000-0000-4000-8000-000000000000"  # The fake website's ID for every loop.
            def resume(n):
                text = f'[Cloudroom automation "Resume after Codex plan limit · cr_seed" due: {loop}]\n\nkeep working'
                return self.service.request("POST", "/v1/sessions/cr_seed/prompts", {"request_id": f"auto_{loop.replace('-', '')}_{n}", "text": text}, 409)
            for n, newer in [(1, "the newer user task"), (2, "no-reply")]:
                (self.repo / "release").unlink(missing_ok=True)
                self.prompt(f"limited{n}", "limit-delay")
                self.wait(lambda: self.status()["current_request"] == f"limited{n}", "limited turn running")
                self.prompt(f"newer{n}", newer)
                self.assertIn(f"newer{n}", self.status()["queue"])
                (self.repo / "release").touch()
                self.wait(lambda: self.status()["receipts"][f"limited{n}"]["state"] == "failed", "limited turn failed")
                self.assertIn("plan limit (not Cloudroom's)", self.status()["receipts"][f"limited{n}"]["error"])
                if newer == "no-reply":
                    self.wait(lambda: (self.repo / "no-reply").exists(), "newer turn running")
                else:
                    self.wait(lambda: self.status()["receipts"][f"newer{n}"]["state"] == "completed", "newer turn completed")
                time.sleep(11)  # One resumer tick: any loop for the old limit must be gone again.
                actions = [a["action"] for a in api.automations if a["action"] in ("create", "delete")]
                self.assertEqual(actions.count("create"), actions.count("delete"), actions)
                resume(n)
                self.assertNotIn(f"auto_{loop.replace('-', '')}_{n}", self.status()["receipts"])
        finally:
            api.close()

    def test_a_rejected_codex_login_holds_the_queue_until_a_new_one_then_runs_all_in_order(self):
        login, done = self.repo / "auth-state", lambda key: self.status()["receipts"][key]["state"] == "completed"
        renewed = lambda: self.service.request("POST", "/v1/accounts/codex/renewed", {})["continued"]
        login.write_text("unauthorized")
        self.seed(); self.start(); self.ready()
        self.prompt("one", "delay one"); self.prompt("two", "two"); self.prompt("three", "three")
        (self.repo / "release").touch()
        self.wait(lambda: self.status()["login_paused"], "held queue")
        self.assertIn("login was rejected (not Cloudroom's)", self.status()["receipts"]["one"]["error"])
        # Neither the same dead login nor a sleep of the sandbox runs or loses a waiting message.
        self.assertEqual(renewed(), [])
        self.service.stop(); self.start(); self.ready()
        self.assertEqual((self.status()["queue"], self.status()["queue_paused"], self.turns()), (["two", "three"], True, ["delay one"]))
        login.write_text("ready")
        self.assertEqual(renewed(), ["cr_seed"])
        self.wait(lambda: done("three"), "waiting messages ran")
        self.assertEqual((self.turns(), self.status()["queue_paused"], renewed()), (["delay one", "keep working", "two", "three"], False, []))
        # A sandbox that slept through the sign-in goes on when it wakes with the new login.
        login.write_text("unauthorized")
        self.prompt("four", "four"); self.wait(lambda: self.status()["login_paused"] and self.status()["queue_paused"], "held again")
        self.service.stop(); login.write_text("ready"); self.start()
        self.wait(lambda: self.turns()[-1] == "keep working" and not self.status()["queue_paused"], "went on after the wake")

    def test_malformed_rollout_does_not_poison_the_journal_or_service_restart(self):
        self.seed(); self.start(); self.ready()
        path = Path(self.status()['native_path'])
        with path.open('ab') as output:
            output.write(b'{"before":true}\n\xff\n{"after":true}\n'); output.flush(); os.fsync(output.fileno())
        time.sleep(2)  # Several capture ticks: a failed backup is logged, never fatal to the agent.
        self.assertEqual(self.status()['state'],'idle')
        self.assertEqual(self.service.request('GET','/v1/health')['status'],'ready')
        self.service.stop(); self.start()
        self.wait(lambda:self.status()['state']=='process_lost','malformed history isolated after restart')
        self.assertIn(b'\xff',path.read_bytes(), 'corrupt source must remain intact')
        records = self.service.records('cr_seed')
        self.assertTrue(any(r['kind']=='native_history_unavailable' for r in records))

    def test_occupied_port_does_not_change_saved_recovery_state(self):
        self.seed([('receipt',{'request_id':'queued','command':'prompt','input':{'text':'hello'},'state':'accepted'})])
        records = lambda: {p.name:p.read_bytes() for p in self.state.glob('*.record')}
        before = records()
        occupied = socket.socket(); occupied.bind(('127.0.0.1',0)); occupied.listen()
        self.env['CLOUDROOM_LISTEN'] = '127.0.0.1:'+str(occupied.getsockname()[1])
        # A port still taken after the wait (3 s in tests) fails the start.
        failed = subprocess.run([str(BINARY)],env=self.env,capture_output=True,timeout=8)
        self.assertNotEqual(failed.returncode,0)
        self.assertEqual(before,records())
        # #1968: a restart's new Core waits while the old one still holds the port, then its state lock, rather than exit 1.
        lock = open(self.state/'lock','a'); fcntl.flock(lock,fcntl.LOCK_EX)
        def release():
            time.sleep(.5); occupied.close(); time.sleep(.5); unchanged.append(before == records()); lock.close()
        unchanged = []; threading.Thread(target=release).start()
        self.start()
        self.assertEqual(unchanged,[True])
        self.wait(lambda:self.status()['receipts']['queued']['state']=='completed','queued work preserved')
        self.assertEqual(self.status()['native_id'],self.native)

    def test_removed_harness_fails_only_its_pending_session(self):
        self.seed()
        cases = {'removed': {'model': 'fixture'}, 'provider': {'provider': 'fixture'},
                 'both': {'model': 'fixture', 'provider': 'fixture'}, 'legacy': {}}
        sequence = 3
        for key, overrides in cases.items():
            for receipt in [
                {'request_id': key, 'command': 'start', 'input': {'harness': 'pi'},
                 'state': 'accepted', **overrides},
                {'request_id': 'queued', 'command': 'prompt', 'input': {'text': 'must not run'},
                 'state': 'accepted'},
            ]:
                sequence += 1
                (self.state / f'{sequence:020}.record').write_text(json.dumps({
                    'sequence': sequence, 'session_id': 'cr_' + key, 'kind': 'receipt', 'data': receipt}))
        before = {p.name: p.read_bytes() for p in self.state.glob('*.record')}
        self.start(); self.ready()
        failed_history = {}
        for key in cases:
            with self.subTest(overrides=key):
                sid = 'cr_' + key
                self.wait(lambda: self.service.session(sid)['receipts']['queued']['state'] == 'failed', 'failed pending queue')
                session = self.service.session(sid)
                self.assertEqual(session['state'], 'failed')
                self.assertEqual(session['receipts'][key]['state'], 'failed')
                # The parent's report reads the prompt's error, so it must say why.
                self.assertEqual(session['receipts']['queued']['error'], 'The selected harness is no longer configured')
                self.assertEqual(session['queue'], [])
                self.assertIsNone(session['native_id'])
                records = self.service.records(sid)
                self.assertFalse(any(r['kind'] == 'harness' or r['data'].get('state') == 'starting' for r in records))
                self.assertTrue(any(r['kind'] == 'state' and r['data'].get('reason') ==
                                    'The selected harness is no longer configured' for r in records))
                connection, response = self.service.stream(sid, records[-2]['sequence'])
                try:
                    self.assertEqual(next_event(response), records[-1])
                finally:
                    response.close(); connection.close()
                failed_history[sid] = records
        self.prompt('unaffected', 'hello')
        self.wait(lambda: self.status()['receipts']['unaffected']['state'] == 'completed', 'other session remains usable')
        self.assertEqual(self.service.request('GET', '/v1/health')['status'], 'ready')
        self.assertTrue(self.service.request('GET', '/v1/dashboard')['runtime']['ready'])
        self.service.stop()
        self.assertNotIn('PoisonError', (self.root / 'service.log').read_text())
        self.assertNotIn('panicked at', (self.root / 'service.log').read_text())

        # Restoring configuration must not revive failed starts. A new pending
        # start also proves saved model/provider selections still override defaults.
        home = self.root / 'pi-home'; home.mkdir()
        self.env.update(CLOUDROOM_PI_HOME=str(home),
                        CLOUDROOM_PI_BINARY=str(Path(__file__).with_name('pi_fixture.py').resolve()),
                        CLOUDROOM_PI_MODEL='changed-model', CLOUDROOM_PI_PROVIDER='changed-provider')
        import struct
        last = max((int(p.stem) for p in self.state.glob('*.record')), default=0)
        for wal in self.state.glob('*.wal'):
            raw, pos = wal.read_bytes(), 0
            while pos + 24 <= len(raw):
                seq, length = struct.unpack_from('<QI', raw, pos + 4)
                last, pos = max(last, seq), pos + 24 + length
        sequence = last + 1
        (self.state / f'{sequence:020}.record').write_text(json.dumps({
            'sequence': sequence, 'session_id': 'cr_configured', 'kind': 'receipt', 'data': {
                'request_id': 'configured', 'command': 'start', 'input': {'harness': 'pi'},
                'state': 'accepted', 'model': 'fixture', 'provider': 'fixture'}}))
        self.start(); self.ready()
        self.wait(lambda: self.service.session('cr_configured')['state'] == 'idle', 'configured pending start')
        # Identity records are partial updates; a later path-only record retains model/provider.
        identity = {}
        for record in self.service.records('cr_configured'):
            if record['kind'] == 'native_identity': identity.update(record['data'])
        self.assertEqual((identity['model'], identity['provider']), ('fixture', 'fixture'))
        configured = self.service.session('cr_configured')
        summary = next(s for s in self.service.request('GET', '/v1/dashboard')['sessions'] if s['id'] == 'cr_configured')
        self.assertEqual((summary['model'], configured['provider']), ('fixture', 'fixture'))
        for key in cases:
            with self.subTest(restored=key):
                sid = 'cr_' + key
                self.assertEqual(self.service.session(sid)['state'], 'failed')
                retry = self.service.request('POST', '/v1/sessions', {'request_id': key, 'harness': 'pi'}, 202)
                self.assertEqual(retry['receipt']['state'], 'failed')
                self.assertEqual(self.service.records(sid), failed_history[sid])
        self.prompt('after-restart', 'hello')
        self.wait(lambda: self.status()['receipts']['after-restart']['state'] == 'completed', 'peer after restart')
        self.assertEqual((self.repo / (self.native + '.requests')).read_text().splitlines(), ['unaffected', 'after-restart'])
        self.service.stop()
        self.assertNotIn('PoisonError', (self.root / 'service.log').read_text())
        self.assertNotIn('panicked at', (self.root / 'service.log').read_text())
        self.assertEqual(before, {name: (self.state / name).read_bytes() for name in before})

    def test_journal_failure_is_unhealthy_until_explicit_recovery(self):
        from workspaces import WorkspaceTests
        WorkspaceTests.api(self)
        self.env['CLOUDROOM_JOURNAL_WAL'] = '0'  # Exercises legacy pending.tmp / .record rename failures.
        self.seed(); self.start(); self.ready()
        self.wait(lambda:self.service.request('GET','/v1/health')['saving']['pending_records']==0,'saved baseline')
        self.assertTrue(self.service.request('GET','/v1/ready')['ready'])
        (self.state/'pending.tmp').mkdir()
        self.service.request('POST','/v1/sessions/cr_seed/prompts',{'request_id':'fault','text':'hello'},503)
        (self.state/'pending.tmp').rmdir()
        # A write that failed before its rename (a full disk) changed nothing, so the next one goes ahead.
        self.prompt('again','hello')
        self.wait(lambda:self.status()['receipts']['again']['state']=='completed','write after a full disk')
        # A rename that failed for anything but space (here EISDIR) is uncertain: nothing is written until a restart
        # reopens the journal. One refused for space (ENOSPC, EDQUOT) changed nothing and keeps it writable (#211).
        target = self.state/f"{self.service.request('GET','/v1/health')['saving']['locally_recorded_through'] + 1:020}.record"
        target.mkdir()
        self.service.request('POST','/v1/sessions/cr_seed/prompts',{'request_id':'uncertain','text':'hello'},503)
        target.rmdir()
        self.service.request('POST','/v1/sessions/cr_seed/prompts',{'request_id':'blocked','text':'hello'},503)
        teleport = {'request_id':'locked','harness':'codex','native_id':'n','model':'fixture','workspace':'root','workspace_name':'repo',
                    'files':[{'path':'n.jsonl','size':1,'sha256':'0'*64,'kind':'native','origin':None}],'handoff':'continue'}
        self.assertIn('room-cli vm run --thread', self.service.request('POST','/v1/teleports',teleport,503)['error'])
        self.assertFalse(self.service.request('GET','/v1/ready',expected=503)['ready'])
        self.assertFalse(self.service.request('GET','/v1/dashboard')['runtime']['ready'])
        self.service.request('POST','/v1/sessions/cr_seed/attachments?request_id=blocked&name=note.txt&kind=file',{},503)
        self.assertFalse((self.repo/'.cloudroom/attachments/blocked/note.txt').exists())
        self.assertTrue(self.service.records('cr_seed'))
        self.service.stop(crash=True); self.start(); self.ready()
        self.prompt('recovered','hello')
        self.wait(lambda:self.status()['receipts']['recovered']['state']=='completed','recording recovered')

    def test_partial_acceptance_and_legacy_enqueue_run_once(self):
        receipt = {"request_id": "pending", "command": "prompt", "input": {"text": "hello"}, "state": "accepted"}
        self.seed([("receipt", receipt)])  # Crash after receipt fsync, before old enqueue fsync.
        self.start()
        self.wait(lambda: self.status()["receipts"]["pending"]["state"] == "completed", "recovered partial acceptance")
        self.assertEqual(self.prompt("pending", "hello")["receipt"]["state"], "completed")
        self.service.request("POST", "/v1/sessions/cr_seed/prompts", {"request_id": "pending", "text": "different"}, 409)
        self.service.stop()
        # Historical logs with a separate enqueue record must not double-queue.
        for pattern in ("*.record", "*.wal"):
            for p in self.state.glob(pattern):
                p.unlink()
        (self.state / "saved").unlink(missing_ok=True)
        path = Path(self.env["CLOUDROOM_CODEX_HOME"]) / "sessions"
        shutil.rmtree(path)
        self.seed([("receipt", receipt), ("enqueue", {"request_id": "pending"})])
        self.start()
        self.wait(lambda: self.status()["receipts"]["pending"]["state"] == "completed", "legacy queue")
        self.ready()
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["pending", "pending"])

    def test_graceful_restart_preserves_queue_and_close_settles_it(self):
        self.seed(); self.start(); self.ready()
        self.prompt("active", "no-reply")
        self.wait(lambda: (self.repo / "no-reply").exists(), "active native command")
        self.prompt("pending", "hello")
        self.service.stop(); self.start()
        self.wait(lambda: self.status()["receipts"]["pending"]["state"] == "completed", "queue after graceful restart")
        self.ready()
        self.assertIn(self.status()["receipts"]["active"]["state"], ["unknown", "unknown_after_restart"])
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["active", "pending"])
        self.prompt("active2", "no-reply"); self.prompt("cancelled", "hello")
        self.service.request("POST", "/v1/sessions/cr_seed/close", {"request_id": "close"}, 202)
        self.wait(lambda: self.status()["state"] == "closed", "deliberate close")
        self.assertEqual(self.status()["receipts"]["cancelled"]["state"], "failed")
        self.service.stop(); self.start()
        self.assertEqual(self.status()["state"], "closed")
        self.assertEqual(self.status()["queue"], [])

    def test_a_tell_waking_a_thread_survives_a_killed_core_once(self):
        # #1927: Core killed while a tell wakes an established thread; the restart wakes it again and sends it once.
        self.seed(self.ran_a_turn + [("state", {"state": "sleeping"})])
        (self.repo / "hold-resume").touch(); self.start()
        self.wait(lambda: self.status()["state"] == "sleeping", "asleep")
        self.prompt("tell", "hello")
        self.wait(lambda: (self.repo / "resume-ready").exists(), "waking")
        self.service.stop(crash=True); (self.repo / "release-resume").touch(); self.start()
        self.wait(lambda: self.status()["receipts"]["tell"]["state"] == "completed", "tell after the restart")
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["tell"])

    def test_a_restart_never_replays_hours_old_tells(self):
        # #3832: messages from other threads left queued too long fail on restart, saying why; the parent hears once.
        self.env["CLOUDROOM_TEST_STALE_TELL_MS"] = "1500"
        self.seed(); self.start(); self.ready()
        self.prompt("active", "no-reply")
        self.wait(lambda: (self.repo / "no-reply").exists(), "running turn")
        relay = lambda key, text="hello": self.service.request("POST", "/v1/sessions/cr_seed/relay", {"request_id": key, "action": "tell", "text": text})
        relay("relay_old_queue")
        relay("relay_silent-k_queue", "[message from thread:thr_kid]\n\n[Cloudroom] Child thread thr_kid has sent nothing for 10 minutes.")
        self.service.request("POST", "/v1/sessions/cr_seed/prompts", {"request_id": "app_tell", "text": "hello"}, 202, headers={"X-Cloudroom-Sender": "thr_x"})
        relay("relay_edit_queue")
        self.service.request("POST", "/v1/sessions/cr_seed/edit", {"request_id": "e1", "target_request_id": "relay_edit_queue", "expected_revision": 1, "text": "edited"}, 202)
        self.prompt("own", "hello")
        time.sleep(2); relay("relay_new_queue")
        self.service.stop(); self.start()
        self.wait(lambda: self.status()["receipts"]["relay_new_queue"]["state"] == "completed", "queue after restart")
        receipts = self.status()["receipts"]
        expired = [(receipts[key]["state"], receipts[key]["error"], receipts[key]["input"].get("quiet")) for key in ("relay_old_queue", "app_tell")]
        why = "Cloudroom restarted while messages from other threads had waited over an hour, so they were not sent."
        self.assertEqual(expired, [("failed", why, True), ("failed", why, None)])
        sent = (self.repo / (self.native + ".requests")).read_text().splitlines()
        # The user's own message goes before what agents sent.
        self.assertEqual(sent, ["active", "own", "relay_silent-k_queue", "relay_edit_queue", "relay_new_queue"])

    def test_a_restart_keeps_old_tells_for_a_manual_resume(self):
        # #3832: a thread whose start timed out waits for the user's resume; its queue, old tells too, stays as it was.
        self.env["CLOUDROOM_TEST_STALE_TELL_MS"] = "1500"
        tell = {"request_id": "relay_old", "command": "prompt", "input": {"text": "hello", "sent": int(time.time() * 1000) - 7200_000}, "state": "accepted"}
        self.seed([("state", {"state": "process_lost", "startup_error": "startup_timeout", "reason": "x"}), ("receipt", tell)])
        self.start(); time.sleep(1)
        self.assertEqual((self.status()["state"], self.status()["queue"]), ("process_lost", ["relay_old"]))

    ran_a_turn = [("receipt", {"request_id": "old", "command": "prompt", "input": {"text": "hello"}, "state": "accepted"}),
                  ("state", {"state": "starting_turn", "request_id": "old"}),
                  ("receipt", {"request_id": "old", "command": "prompt", "input": {"text": "hello"}, "state": "completed"})]

    def cut_off_wake(self, end):
        # #1927: Core killed after an archive or close was saved, mid-wake: its queued tell fails unsent, as before.
        self.seed(self.ran_a_turn + [("state", {"state": "resuming"}),
                                     ("receipt", {"request_id": "tell", "command": "prompt", "input": {"text": "hello"}, "state": "accepted"}), end])
        self.start(); time.sleep(1)
        self.assertEqual(self.status()["receipts"]["tell"]["state"], "failed")
        self.assertFalse((self.repo / (self.native + ".requests")).exists())

    def test_a_cut_off_wake_never_sends_to_an_archived_thread(self):
        self.cut_off_wake(("archive", {"archived": True}))

    def test_a_cut_off_wake_never_sends_to_a_closing_thread(self):
        self.cut_off_wake(("receipt", {"request_id": "close", "command": "close", "input": {}, "state": "accepted"}))

    def test_a_turn_a_killed_core_cut_off_says_why(self):
        # #1763: the supervisor passes the killed run's exit status; without one the reason stays neutral.
        self.seed(); self.start(); self.ready()
        for key, status, why in [("plain", None, "Cloudroom restarted while"), ("killed", "137", "Cloudroom restarted after signal 9 while"),
                                 ("exited", "1", "Cloudroom restarted after exit status 1 while"), ("junk", "x", "Cloudroom restarted while")]:
            self.prompt(key, "no-reply")
            self.wait(lambda: (self.repo / "no-reply").exists(), key)
            (self.repo / "no-reply").unlink()
            # An Accounts switch's sleep still waiting is done by the restart, never an error (#1985).
            self.service.request("POST", "/v1/sessions/cr_seed/sleep", {"request_id": key + "_sleep"}, 202)
            self.service.stop(crash=True)
            self.env.pop("CLOUDROOM_PREVIOUS_EXIT", None)
            if status: self.env["CLOUDROOM_PREVIOUS_EXIT"] = status
            self.start(); self.ready()
            receipt = self.status()["receipts"][key]
            self.assertEqual(receipt["state"], "unknown_after_restart")
            self.assertEqual(receipt.get("error"), why + " this ran; its result is unknown.")
            sleep = self.status()["receipts"][key + "_sleep"]
            self.assertEqual((sleep["state"], sleep.get("error")), ("completed", None))
        # A child's cut-off turn says why too: its parent hears of it (#4500).
        self.service.request("POST", "/v1/sessions", {"request_id": "kid", "parent_session": "cr_seed", "prompt": "hold"}, 202)
        child = lambda: self.service.session("cr_child_kid")
        self.wait(lambda: child()["state"] == "running", "running child")
        self.service.stop(crash=True); self.env["CLOUDROOM_PREVIOUS_EXIT"] = "137"; self.start(); self.ready()
        self.wait(lambda: child()["receipts"]["task_kid"]["state"] == "unknown_after_restart", "cut child turn")
        self.assertEqual(child()["receipts"]["task_kid"].get("error"), "Cloudroom restarted after signal 9 while this ran; its result is unknown.")
        self.wait(lambda: "notice_cr_child_kid_task_kid" in self.status()["receipts"], "parent notice for the cut turn")

    def test_manual_stop_keeps_queue_paused_across_restart_until_resume(self):
        self.seed(); self.start(); self.ready()
        self.prompt("running", "hold")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        self.prompt("queued", "hello")
        self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id": "stop"}, 202)
        self.wait(lambda: self.status()["receipts"]["stop"]["state"] == "completed", "stop acknowledgement")
        self.ready()
        self.assertTrue(self.status()["queue_paused"])
        self.assertEqual(self.status()["queue"], ["queued"])
        self.service.stop(); self.start(); self.ready()
        self.assertTrue(self.status()["queue_paused"])
        self.assertEqual(self.status()["queue"], ["queued"])
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["running"])
        self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id": "resume"}, 202)
        self.wait(lambda: self.status()["receipts"]["queued"]["state"] == "completed", "resumed queue")
        self.assertFalse(self.status()["queue_paused"])
        self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id": "resume"}, 202)
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["running", "queued"])

    def compact(self, text="keep going"):
        body = {"request_id": "relay_compact", "action": "compact", "text": text}
        return self.service.request("POST", "/v1/sessions/cr_seed/relay", body)

    def turns(self):
        rollout = Path(self.env["CLOUDROOM_CODEX_HOME"]) / "sessions" / (self.native + ".jsonl")
        return [json.loads(line)["text"] for line in rollout.read_text().splitlines() if '"fixture": "turn"' in line]

    def test_a_compaction_asked_for_mid_turn_runs_after_it_then_its_follow_up(self):
        # `room-cli thread compact --self`: once the turn ends it compacts, then its follow-up goes before older messages.
        self.seed(); self.start(); self.ready()
        self.prompt("running", "delay")
        self.wait(lambda: self.status()["current_request"] == "running", "running turn")
        self.prompt("queued", "hello")
        self.assertEqual(self.compact()["state"], "accepted")
        (self.repo / "release").touch()
        self.wait(lambda: self.status()["receipts"]["queued"]["state"] == "completed", "queue after compaction")
        self.assertEqual(self.status()["receipts"]["relay_compact"]["state"], "completed")
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(),
                         ["running", "/compact", "relay_compact_then", "queued"])
        self.assertEqual(self.turns()[-2], "Your context was compacted.\n\nkeep going")

    def test_a_failed_compaction_still_sends_an_honest_follow_up(self):
        self.seed(); self.start(); self.ready()
        (self.repo / "compact-mode").write_text("reject")
        self.compact()
        self.wait(lambda: self.status()["receipts"].get("relay_compact_then", {}).get("state") == "completed", "follow-up")
        self.assertIn(self.status()["receipts"]["relay_compact"]["state"], ["failed", "unknown"])
        self.assertTrue(self.turns()[-1].startswith("Context compaction failed: "), self.turns()[-1])
        self.assertTrue(self.turns()[-1].endswith("Your context is unchanged.\n\nkeep going"))

    def test_a_stop_drops_a_waiting_compaction_and_its_follow_up(self):
        self.seed(); self.start(); self.ready()
        self.prompt("running", "hold")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        self.compact()
        self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id": "stop"}, 202)
        self.wait(lambda: self.status()["receipts"]["relay_compact"]["state"] == "interrupted", "cancelled compaction")
        self.ready()
        self.assertNotIn("relay_compact_then", self.status()["receipts"])
        self.assertEqual(self.status()["queue"], [])
        self.assertNotIn("/compact", (self.repo / (self.native + ".requests")).read_text().splitlines())

    def test_queue_list_marks_only_clipped_relay_previews(self):
        self.seed(); self.start(); self.ready()
        self.prompt("running", "hold")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        path = "/v1/sessions/cr_seed/relay"
        prefix = "é" * 3999
        for key, text in [("long", prefix + "xy"), ("exact", prefix + "x")]:
            self.service.request("POST", path, {"request_id": f"relay_{key}_queue", "action": "tell", "text": text})
        listed = self.service.request("POST", path, {"request_id": "list", "action": "queue_list"})
        self.assertEqual([m["text"] for m in listed["queuedMessages"]], [prefix + "…", prefix + "x"])
        self.assertEqual([m.get("truncated") for m in listed["queuedMessages"]], [True, None])
        self.assertTrue(listed["truncated"])

    def test_a_tell_during_a_stop_waits_paused_once(self):
        # #982: a child's tell while its parent's Stop was landing was refused, so the report was lost.
        self.seed(); self.start(); self.ready()
        self.prompt("running", "hold")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        (self.repo / "hold-interrupt").touch()
        self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id": "stop"}, 202)
        tell = {"request_id": "relay_report", "action": "tell", "text": "done"}
        self.assertTrue(self.service.request("POST", "/v1/sessions/cr_seed/relay", tell)["paused"])
        # A retry keeps the one accepted message.
        self.assertEqual(self.service.request("POST", "/v1/sessions/cr_seed/relay", tell)["state"], "accepted")
        (self.repo / "hold-interrupt").unlink()
        self.wait(lambda: self.status()["receipts"]["stop"]["state"] == "completed", "stop")
        self.ready()
        self.assertTrue(self.status()["queue_paused"])
        self.assertEqual(self.status()["queue"], ["relay_report"])

    def test_a_parent_tell_restarts_a_child_the_parent_stopped_but_never_one_the_user_did(self):
        # #485, #602, #768: a tell to a child its parent had stopped only queued, paused for good.
        self.seed(); self.start(); self.ready()
        relay = lambda key, action="tell": self.service.request("POST", "/v1/sessions/cr_seed/relay", {"request_id": key, "action": action, **({"text": "hello"} if action == "tell" else {})})
        stop = lambda key: self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id": key}, 202)
        relay("relay_stop", "stop")
        self.wait(lambda: self.status()["queue_paused"], "parent's stop")
        relay("relay_go")
        self.wait(lambda: self.status()["receipts"].get("relay_go", {}).get("state") == "completed", "tell after the parent's stop")
        self.assertFalse(self.status()["queue_paused"])
        # The user's Stop sticks, also one after the parent's.
        for steps in [["user_stop"], ["relay_stop2", "user_stop2"]]:
            for key in steps:
                relay(key, "stop") if key.startswith("relay_") else stop(key)
            self.wait(lambda: self.status()["queue_paused"], "stopped")
            tell = f"relay_wait_{len(steps)}"
            self.assertTrue(relay(tell)["paused"], steps)
            self.assertEqual(self.status()["queue"], [tell])
            self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id": f"resume_{len(steps)}"}, 202)
            self.wait(lambda: self.status()["receipts"][tell]["state"] == "completed", "user's resume")

    def test_a_parent_tell_wakes_a_restored_child_unless_the_user_stopped_it(self):
        self.seed(); self.start(); self.ready()
        path = "/v1/sessions/cr_seed/"
        for key, stopped in [("relay_go_queue", False), ("relay_steer", False), ("relay_wait", True)]:
            if stopped:
                self.service.request("POST", path + "stop", {"request_id": "user_stop"}, 202)
            if key == "relay_steer":
                # The app archives a shared session and sends a separate Stop while its sandbox stays open.
                self.service.request("POST", path + "archive", {"request_id": "app_archive", "archived": True})
                self.service.request("POST", path + "stop", {"request_id": "archive_extra"}, 202)
            else:
                self.service.request("POST", path + "relay", {"request_id": "archive_" + key, "action": "archive"})
            self.wait(lambda: self.status()["state"] == "sleeping", "archived child asleep")
            self.service.request("POST", path + "archive", {"request_id": "restore_" + key, "archived": False})
            tell = self.service.request("POST", path + "relay", {"request_id": key, "action": "tell", "text": "hello"})
            if stopped:
                self.assertTrue(tell["paused"])
                self.assertEqual(self.status()["queue"], [key])
            else:
                self.assertFalse(tell.get("paused"), tell)
                self.wait(lambda: self.status()["receipts"][key]["state"] == "completed", "tell after restore")

    def test_a_parent_tell_restarts_a_child_whose_agent_was_killed(self):
        # #1629: a child killed twice (signal 9) stays lost, and its parent's tell got 409, which the website calls busy.
        self.seed(); self.start(); self.ready()
        pids = lambda: [r["data"]["pid"] for r in self.service.records("cr_seed") if r["kind"] == "harness" and r["data"]["pid"]]
        def lose():  # SIGKILL until the one automatic recovery is spent.
            while self.status()["state"] != "process_lost":
                n = len(pids()); os.kill(pids()[-1], signal.SIGKILL)
                self.wait(lambda: self.status()["state"] == "process_lost" or (len(pids()) > n and self.status()["state"] == "idle"), "lost or recovered")
        relay = lambda key, text="hello", expected=200: self.service.request("POST", "/v1/sessions/cr_seed/relay", {"request_id": key, **(text if isinstance(text, dict) else {"action": "tell", "text": text})}, expected)
        # Kill the agent during a running turn. This recovery case needs no detached tool process.
        self.prompt("running", "hold-turn")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        relay("steered")
        self.wait(lambda: self.status()["receipts"]["steered_steer"]["state"] == "completed", "steered tell")
        lose(); launched = len(pids())
        # Rows: (step, tell, its status, whether it restarts the agent).
        for step, key, text, expected, restarts in [
            (None, "steered", "hello", 200, False),
            (None, "sibling", "[message from thread:thr_other]\n\nhello", 409, False),
            (None, "parent_tell", "hello", 200, True),
            (None, "parent_tell", "hello", 200, False),  # A retry restarts nothing more.
            # Its own child's turn report restarts it too: it may be all the lost parent waits for.
            ("lose", "child_report", {"action": "report", "child": "thr_kid", "state": "completed", "reply": "done"}, 200, True),
            ("stop", "stopped", "hello", 409, False),
            ("archive", "archived", "hello", 409, False),
        ]:
            if step == "lose": lose()
            if step == "stop":
                self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id": "user_stop"}, 202)
                self.wait(lambda: self.status()["queue_paused"], "stopped"); lose()
            if step == "archive":
                self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id": "user_resume"}, 202)
                self.ready(); lose()
                self.service.request("POST", "/v1/sessions/cr_seed/relay", {"request_id": "parent_archive", "action": "archive"})
                self.wait(lambda: self.status()["archived"], "archived")
            launched = len(pids())
            relay(key, text, expected)
            if restarts:
                self.wait(lambda: self.status()["receipts"][key]["state"] == "completed", "tell after restart")
            self.assertEqual(len(pids()), launched + restarts, key)
        self.assertEqual(self.status()["native_id"], self.native)
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["running", "parent_tell", "child_report"])

    def test_a_relayed_report_whose_steer_died_with_the_agent_is_queued(self):
        # A report steered into a turn whose agent then died was taken as delivered, so the parent never heard of it.
        self.seed(); self.start(); self.ready()
        self.prompt("running", "hold")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        (self.repo / "steer-die").touch()
        report = {"request_id": "n_kid", "action": "report", "child": "thr_kid", "state": "completed", "reply": "done"}
        self.service.request("POST", "/v1/sessions/cr_seed/relay", report)
        (self.repo / "steer-die").unlink()
        receipts = lambda: self.status()["receipts"]
        self.wait(lambda: receipts().get("n_kid", {}).get("state") == "completed", "queued report")
        self.assertTrue(receipts()["n_kid_steer"]["state"].startswith("unknown"))
        # A retry of the report adds nothing.
        self.assertEqual(self.service.request("POST", "/v1/sessions/cr_seed/relay", report)["state"], "completed")

    def test_a_childs_report_never_passes_its_own_queued_tell(self):
        # #3074: a child's help request that couldn't join the parent's turn queued, and its later report joined it.
        self.seed(); self.start(); self.ready()
        self.prompt("running", "hold")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        relay = lambda body, sender=None: self.service.request("POST", "/v1/sessions/cr_seed/relay", body, headers={"X-Cloudroom-Sender": sender} if sender else None)
        report = lambda key, child, title=None: relay({"request_id": key, "action": "report", "child": child, "state": "completed", "title": title})
        (self.repo / "steer-refuse").touch()
        relay({"request_id": "help", "action": "tell", "text": "[bb message from thread:thr_kid]\n\nhelp"})
        report("n_one", "thr_one", "Review (thr_other) logs\nmore")  # Its title names another child and runs on.
        # The website's header names a tell's sender; a tag it forwards names someone else.
        relay({"request_id": "fwd", "action": "tell", "text": "[message from thread:thr_other]\n\nfyi"}, "thr_two")
        (self.repo / "steer-refuse").unlink()
        relay({"request_id": "later_queue", "action": "tell", "text": "[message from thread:thr_three]\n\nlater"})  # --mode queue
        report("n_kid", "thr_kid"); report("n_one_2", "thr_one"); report("n_other", "thr_other")
        relay({"request_id": "fwd_2", "action": "tell", "text": "more"}, "thr_two"); report("n_three", "thr_three")
        # Each thread's newer message queues behind its own older one; another's, or one behind a `--mode queue` tell,
        # still joins the running turn. A report right behind another report joins that one.
        self.assertEqual(self.status()["queue"], ["help", "n_one", "fwd", "later_queue", "n_kid", "fwd_2"])
        self.assertEqual(self.status()["receipts"]["n_one_2"]["input"]["target_request_id"], "n_kid")
        for key in ["n_other", "n_three"]:
            self.assertEqual(self.status()["receipts"][key + "_steer"]["state"], "completed", key)

    def test_a_parent_tell_retries_a_child_whose_agent_never_started(self):
        # #2036: a child whose agent failed to start before any turn refused every tell, which the website called busy.
        codex = self.root / "codex"; codex.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(__file__).resolve()}" "$@"\n')
        self.env["CLOUDROOM_CODEX_BINARY"] = str(codex)
        codex.chmod(0o755); self.start()
        self.service.request("POST", "/v1/sessions", {"request_id": "warm"}, 202)  # Its login check stays cached.
        codex.chmod(0o644)  # The agent can't be spawned, like a sandbox out of processes.
        self.service.request("POST", "/v1/sessions", {"request_id": "kid", "parent_thread": "thr_up"}, 202)
        kid = lambda: self.service.session("cr_kid")
        self.wait(lambda: kid()["state"] == "failed", "failed start")
        relay = lambda key, expected=200: self.service.request("POST", "/v1/sessions/cr_kid/relay", {"request_id": key, "action": "tell", "text": "hello"}, expected)
        # Still failing: the tell starts it again once and fails with the real cause; nothing ran.
        relay("still")
        self.wait(lambda: kid()["receipts"]["still"]["state"] == "failed", "failed retry")
        self.assertTrue(kid()["receipts"]["still"]["error"])
        pids = lambda: [r["data"]["pid"] for r in self.service.records("cr_kid") if r["kind"] == "harness"]
        self.wait(lambda: pids()[-1] is None, "failed agent gone")
        # Recovered: the next tell starts the agent and runs once, also when the relay is retried.
        codex.chmod(0o755)
        relay("fixed")
        self.wait(lambda: kid()["receipts"]["fixed"]["state"] == "completed", "tell after retry")
        relay("fixed")
        self.assertEqual((self.repo / (kid()["native_id"] + ".requests")).read_text().splitlines(), ["fixed"])

    def test_an_agent_linked_to_the_images_launcher_installs_and_runs_on_its_first_start(self):
        # Droid, Agent Zero and OpenClaw are links to the image's launcher, which installs the agent its link names. Core
        # ran the launcher by its own path, so it looked for an agent called "launch" and the start failed (2026-11-24).
        home, launcher = Path(self.env["CLOUDROOM_ACCOUNT_HOME"]), self.root / "agents" / "launch"
        installs, ran = self.root / "installs", self.root / "droid-ran"
        launcher.parent.mkdir()
        # The real Droid, as far as Core's start needs it: ACP's initialize and session/new.
        (self.root / "agents" / "droid.real").write_text(f"""#!{sys.executable}
import json, sys
open({str(ran)!r}, "a").write(" ".join(sys.argv[1:]) + "\\n")
for line in sys.stdin:
    ask = json.loads(line)
    if "id" not in ask: continue
    result = {{"protocolVersion": 1, "agentCapabilities": {{"loadSession": True}}}} if ask["method"] == "initialize" else \\
        {{"sessionId": "0b8f3c3e-6d1a-4d44-9b56-2f4b1a7c9e10", "modes": {{"currentModeId": "auto-high"}}}} if ask["method"] == "session/new" else {{}}
    print(json.dumps({{"jsonrpc": "2.0", "id": ask["id"], "result": result}}), flush=True)
""")
        # The image's launcher (web/sandbox-image.sh): it installs the agent named by $0, then runs it.
        launcher.write_text(f'#!/bin/bash\nname=${{0##*/}}\nif [ "$0" -ef {launcher} ]; then\n  echo "$name" >> {installs}\n'
                            f'  [ ! -f {launcher.parent}/$name.real ] || {{ cp {launcher.parent}/$name.real "$0.new" && chmod +x "$0.new" && mv -f "$0.new" "$0"; }}\n'
                            f'  [ ! "$0" -ef {launcher} ] || {{ echo "Cloudroom could not install $name in this sandbox." >&2; exit 1; }}\nfi\nexec "$0" "$@"\n')
        launcher.chmod(0o755)
        (home / ".local" / "bin").mkdir(parents=True); (home / ".factory").mkdir()
        (home / ".local" / "bin" / "droid").symlink_to(launcher)
        self.env["CLOUDROOM_TEST_LAUNCH"] = str(launcher)
        self.start()
        self.service.request("POST", "/v1/sessions", {"request_id": "first", "harness": "droid"}, 202)
        first = lambda: self.service.session("cr_first")
        until(lambda: first()["state"] in ("idle", "failed"), "Droid's first start", 20)
        self.assertEqual(first()["state"], "idle", first().get("failure"))
        self.assertEqual(installs.read_text(), "droid\n", "the launcher installed Droid by its own name, once")
        self.assertEqual(ran.read_text(), "exec --output-format acp\n", "the real Droid ran, in the same Core")

    def test_a_relayed_tell_keeps_the_sender_the_website_names(self):
        # #1369: a Cloud parent's tell to its own child showed as the user's message. Steered and queued alike.
        self.seed(); self.start(); self.ready()
        self.prompt("running", "hold")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        # #1517: `tell --mode queue` comes with an ID ending `_queue` and waits for the running turn, never steers it.
        self.service.request("POST", "/v1/sessions/cr_seed/relay", {"request_id": "q_wait_queue", "action": "tell", "text": "later"})
        self.assertEqual((self.status()["queue"], self.status()["receipts"].get("q_wait_queue_steer")), (["q_wait_queue"], None))
        for key, sender, expected in [("s_named", "thr_parent", "thr_parent"), ("q_named", "thr_parent", "thr_parent"),
                                      ("q_bad", "cr_session", None), ("q_none", None, None)]:
            if key == "q_named":
                self.service.request("POST", "/v1/sessions/cr_seed/interrupt", {"request_id": "halt", "target_request_id": "running"}, 202)
                self.ready()
            headers = {"X-Cloudroom-Sender": sender} if sender else None
            self.service.request("POST", "/v1/sessions/cr_seed/relay", {"request_id": key, "action": "tell", "text": "next"}, headers=headers)
            receipt = self.status()["receipts"][key + "_steer" if key.startswith("s_") else key]
            self.assertEqual((receipt["input"].get("sender_thread_id"), receipt["input"]["text"]), (expected, "next"), key)
            if key.startswith("q_"): self.ready()

    def test_a_late_turn_report_never_unarchives_a_child(self):
        # #1000: a report the child had in flight when its parent archived it made `thread list` show it again. Any
        # other report, say from a session that replaced it after a restore, still updates it.
        self.seed([("receipt", {"request_id": "done", "command": "prompt", "input": {}, "state": "completed"}),
                   ("child_state", {"child": "thr_gone", "state": "archived", "late": ["n_late"]}),
                   ("child_state", {"child": "thr_live", "state": "running"}),
                   # #1579: this thread took this report already, and the child runs a newer turn since.
                   ("receipt", {"request_id": "n_busy", "command": "prompt", "input": {}, "state": "completed"}),
                   ("child_state", {"child": "thr_busy", "state": "running"}),
                   # A start the website hasn't named yet holds back only a child no session here knows.
                   ("child_start", {"request_id": "unnamed", "body": {}})])
        # An earlier session of this thread, closed by a harness switch, still has a turn to report.
        for n, (kind, data) in enumerate([("receipt", {"request_id": "s", "command": "start", "input": {"parent_thread": "thr_up"}, "state": "completed"}),
                                          ("receipt", {"request_id": "old", "command": "prompt", "input": {}, "state": "completed"}),
                                          ("state", {"state": "closed"})], len(list(self.state.glob("*.record"))) + 1):
            (self.state / f"{n:020}.record").write_text(json.dumps({"sequence": n, "session_id": "cr_old", "kind": kind, "data": data}))
        self.start(); self.ready()
        for child, request, known in [("thr_gone", "n_late", "archived"), ("thr_gone", "n_new", "replied"),
                                      ("thr_live", "n_live", "replied"), ("thr_busy", "n_busy", "running")]:
            report = {"request_id": request, "action": "report", "child": child, "state": "completed"}
            self.service.request("POST", "/v1/sessions/cr_seed/relay", report)
            self.assertEqual(self.status()["child_states"][child], known)
        self.service.request("POST", "/v1/sessions/cr_seed/relay", {**report, "request_id": "n_new_kid", "child": "thr_new"}, 503)
        # As a child, its archive names the turns not reported yet: its own and an earlier session's.
        archived = self.service.request("POST", "/v1/sessions/cr_seed/relay", {"request_id": "bye", "action": "archive"})
        for late in ["notice_cr_seed_done", "notice_cr_old_old"]:
            self.assertIn(late, archived["late"])

    def test_child_notice_steers_a_busy_parent_and_queues_for_an_idle_one(self):
        self.seed(); self.start(); self.ready()
        self.prompt("running", "hold")
        self.wait(lambda: self.status()["state"] == "running", "running turn")
        self.service.request("POST", "/v1/sessions", {"request_id": "kid", "parent_session": "cr_seed", "prompt": "hello"}, 202)
        receipts = lambda: self.status()["receipts"]
        self.wait(lambda: receipts().get("notice_cr_child_kid_task_kid_steer", {}).get("state") == "completed", "steered notice")
        self.assertIn("completed", receipts()["notice_cr_child_kid_task_kid_steer"]["input"]["text"])
        self.assertNotIn("notice_cr_child_kid_task_kid", receipts())
        # #1579: a steer confirmed after its turn ended still counts; the notice is never queued a second time.
        (self.repo / "steer-late").touch()
        self.service.request("POST", "/v1/sessions/cr_child_kid/prompts", {"request_id": "late", "text": "hello"}, 202)
        self.wait(lambda: receipts().get("notice_cr_child_kid_late_steer", {}).get("state") == "completed", "late steer")
        self.ready()
        self.assertNotIn("notice_cr_child_kid_late", receipts())
        (self.repo / "steer-late").unlink()
        self.service.request("POST", "/v1/sessions/cr_child_kid/prompts", {"request_id": "again", "text": "hello"}, 202)
        self.wait(lambda: receipts().get("notice_cr_child_kid_again", {}).get("state") == "completed", "queued notice")
        self.assertNotIn("notice_cr_child_kid_again_steer", receipts())
        # A running turn whose prompt Core marked unknown still takes the steer; no copy is queued meanwhile (#1579).
        self.ready(); self.prompt("unsure", "unsure")
        self.wait(lambda: self.status()["state"] == "running" and receipts()["unsure"]["state"] == "unknown", "unsure turn")
        self.service.request("POST", "/v1/sessions/cr_child_kid/prompts", {"request_id": "doubt", "text": "hello"}, 202)
        self.wait(lambda: receipts().get("notice_cr_child_kid_doubt_steer", {}).get("state") == "completed", "unsure steer")
        time.sleep(.5)
        self.assertNotIn("notice_cr_child_kid_doubt", receipts())
        # A refused steer for a turn with a reply still queues it: the reply only repeats that steer's own.
        (self.repo / "steer-refuse").touch()
        self.service.request("POST", "/v1/sessions/cr_child_kid/prompts", {"request_id": "spoke", "text": "long"}, 202)
        self.wait(lambda: receipts().get("notice_cr_child_kid_spoke_steer", {}).get("state") == "failed", "refused steer")
        self.wait(lambda: "notice_cr_child_kid_spoke" in receipts(), "queued fallback")
        (self.repo / "steer-refuse").unlink()

    def test_a_finished_shared_child_frees_its_agent_soon_and_keeps_its_whole_reply(self):
        # #339: idle children in the parent's sandbox kept their agent loaded for 30 minutes and ran it out of memory.
        self.seed(); self.start(); self.ready()
        self.service.request("POST", "/v1/sessions", {"request_id": "kid", "parent_session": "cr_seed", "prompt": "long"}, 202)
        child = lambda: self.service.session("cr_child_kid")
        self.wait(lambda: "notice_cr_child_kid_task_kid" in self.status()["receipts"], "parent notice")
        until(lambda: child()["state"] == "sleeping", "finished child asleep", 45)
        self.assertEqual(self.status()["state"], "idle")
        # The whole reply outlives the sleep and a restart, outside the history journal; the journal's copy says it is cut.
        self.service.stop(); self.start(); self.ready()
        self.assertEqual(child()["state"], "sleeping")
        saved = json.loads((self.state / "replies" / "cr_child_kid.json").read_text())
        self.assertEqual(saved, {"request_id": "task_kid", "text": LONG_REPLY})
        copies = [r["data"]["text"] for r in self.service.records("cr_child_kid") if r["kind"] == "child_reply"]
        self.assertEqual(copies, [LONG_REPLY[:32768] + "\n\n[reply truncated: 40004 chars, showing first 32768]"])
        self.service.request("POST", "/v1/sessions/cr_child_kid/prompts", {"request_id": "again", "text": "hello"}, 202)
        until(lambda: child()["receipts"]["again"]["state"] == "completed", "woken child turn", 10)
        self.wait(lambda: "notice_cr_child_kid_again" in self.status()["receipts"], "second notice")

    def test_parent_hears_once_of_a_turn_cut_by_restart_and_nothing_of_a_detached_child(self):
        self.seed(); self.start(); self.ready()
        self.service.request("POST", "/v1/sessions", {"request_id": "kid", "parent_session": "cr_seed", "prompt": "hold"}, 202)
        child = lambda: self.service.session("cr_child_kid")
        receipts = lambda: self.status()["receipts"]
        self.wait(lambda: child()["state"] == "running", "running child")
        self.service.stop(); self.start(); self.ready()
        self.wait(lambda: child()["state"] == "idle", "resumed child")
        self.assertIn(child()["receipts"]["task_kid"]["state"], ["unknown", "unknown_after_restart"])
        # #4500: a restart stops parent and child at once, so the parent hears of the cut turn, with why, once.
        self.wait(lambda: receipts().get("notice_cr_child_kid_task_kid", {}).get("state") == "completed", "notice for the cut turn")
        self.assertIn("Cloudroom restarted", receipts()["notice_cr_child_kid_task_kid"]["input"]["text"])
        self.service.request("POST", "/v1/sessions/cr_child_kid/prompts", {"request_id": "first", "text": "hello"}, 202)
        self.wait(lambda: "notice_cr_child_kid_first" in receipts(), "notice for a turn after the restart")
        self.wait(lambda: self.status()["state"] == "idle", "parent idle again")
        self.service.stop(); self.start(); self.ready()
        time.sleep(.5)
        self.assertEqual([r for r in receipts() if r.startswith("notice_cr_child_kid_task_kid")], ["notice_cr_child_kid_task_kid"])
        self.wait(lambda: self.status()["state"] == "idle", "parent idle after another restart")
        self.service.request("POST", "/v1/sessions/cr_child_kid/detach", {}, 202)
        self.service.request("POST", "/v1/sessions/cr_child_kid/prompts", {"request_id": "again", "text": "hello"}, 202)
        self.wait(lambda: child()["receipts"]["again"]["state"] == "completed", "detached child turn")
        time.sleep(.5)
        self.assertNotIn("notice_cr_child_kid_again", receipts())

    def test_a_childs_turn_lost_before_core_stops_stays_reportable(self):
        # #4500: systemd signals every agent with Core, so a child's agent may exit before Core knows it is stopping,
        # and its notice may not go out before Core stops. Its lost turn is marked, so the next Core still reports it.
        self.seed(); self.start(); self.ready()
        self.service.request("POST", "/v1/sessions", {"request_id": "kid", "parent_session": "cr_seed", "prompt": "hold"}, 202)
        child = lambda: self.service.session("cr_child_kid")
        receipts = lambda: self.status()["receipts"]
        self.wait(lambda: child()["state"] == "running", "running child")
        harness = next(r["data"]["pid"] for r in reversed(self.service.records("cr_child_kid")) if r["kind"] == "harness" and r["data"]["pid"])
        os.kill(harness, signal.SIGTERM)
        self.wait(lambda: child()["receipts"]["task_kid"]["state"] == "unknown_after_restart", "lost child turn")
        lost = child()["receipts"]["task_kid"]
        self.assertIs(lost["input"].get("restart"), True)
        self.assertFalse(lost.get("error", "").startswith("Cloudroom restarted"))
        self.wait(lambda: "notice_cr_child_kid_task_kid" in receipts(), "notice for the lost turn")
        self.wait(lambda: self.status()["state"] == "idle", "parent idle again")
        self.service.stop(); self.start(); self.ready()
        time.sleep(.5)
        self.assertEqual([r for r in receipts() if r.startswith("notice_cr_child_kid_task_kid")], ["notice_cr_child_kid_task_kid"])

    def test_resumed_codex_gets_a_tool_failure_for_a_local_plugin(self):
        self.seed(); self.start(); self.ready()
        self.prompt("first", "local-tool")
        self.wait(lambda: self.status()["receipts"]["first"]["state"] == "completed", "tool turn")
        tool, question = json.loads((self.repo / "tool-replies").read_text())
        self.assertEqual(question["error"]["code"], -32601)
        self.assertEqual(tool, {"id": 0, "result": {"success": False, "contentItems": [
            {"type": "inputText", "text": "Local plugin tools are unavailable in Cloud threads."}]}})

    def test_codex_goal_turns_are_tracked_paused_by_stop_and_resumed_by_the_user(self):
        self.seed(); self.start(); self.ready()
        self.prompt("first", "goal")
        self.wait(lambda: (self.repo / "goal-turn").exists(), "goal continuation")
        auto = "auto_" + (self.repo / "goal-turn").read_text()
        self.wait(lambda: self.status()["state"] == "running" and auto in self.status()["receipts"], "tracked goal turn")
        self.prompt("queued", "hello")
        self.assertEqual(self.status()["queue"], ["queued"])
        self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id": "stop"}, 202)
        self.wait(lambda: self.status()["receipts"][auto]["state"] == "interrupted", "stopped goal turn")
        goals = lambda: [json.loads(line) for line in (self.repo / (self.native + ".goal")).read_text().splitlines()]
        self.assertEqual(goals(), [{"threadId": self.native, "status": "paused", "origin": "user"}])
        self.service.request("POST", "/v1/sessions/cr_seed/goal", {"request_id": "resume-goal", "status": "active"}, 202)
        self.wait(lambda: self.status()["receipts"]["resume-goal"]["state"] == "completed", "resumed goal")
        self.assertEqual(goals()[-1], {"threadId": self.native, "status": "active", "origin": "user"})

    def test_agent_crash_recovers_once_and_failed_resume_settles_queue(self):
        self.seed(); self.start(); self.ready()
        self.prompt("crash", "crash")
        self.wait(lambda: (self.repo / "crash-ready").exists(), "crash gate")
        self.prompt("pending", "hello")
        (self.repo / "release-crash").touch()
        self.wait(lambda: self.status()["receipts"]["pending"]["state"] == "completed", "agent crash recovery")
        self.ready()
        self.assertEqual(self.status()["receipts"]["crash"]["state"], "unknown_after_restart")
        # #2360: the lost turn names its agent and the diagnostic that holds its stderr, even after the recovery.
        self.assertRegex(self.status()["receipts"]["crash"]["error"], r"^Codex: harness \D+ \(signal 15; diagnostic \S+\)$")
        (self.repo / "release-crash").unlink(); (self.repo / "crash-ready").unlink()
        self.prompt("crash2", "crash")
        self.wait(lambda: (self.repo / "crash-ready").exists(), "second crash gate")
        self.prompt("unrun", "hello")
        (self.repo / "reject-resume").touch(); (self.repo / "release-crash").touch()
        self.wait(lambda: self.status()["state"] == "process_lost", "failed resume")
        self.wait(lambda: self.status()["receipts"]["unrun"]["state"] == "failed", "failed pending receipt")
        self.assertRegex(self.status()["receipts"]["unrun"]["error"], r"^Native resume failed.* \(after Codex: harness \D+ \(signal 15; diagnostic \S+\)\)$")
        launches = len([r for r in self.service.records("cr_seed") if r["kind"] == "harness" and r["data"]["pid"] is not None])
        time.sleep(.5)
        self.assertEqual(len([r for r in self.service.records("cr_seed") if r["kind"] == "harness" and r["data"]["pid"] is not None]), launches)
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["crash", "pending", "crash2"])
        self.wait(lambda: self.status()['state']=='process_lost' and self.status().get('startup_error')=='resume_failed', 'classified failure')
        (self.repo / 'reject-resume').unlink()
        time.sleep(.5)
        self.service.request('POST','/v1/sessions/cr_seed/resume',{'request_id':'retry-resume'},202)
        self.wait(lambda:self.status()['receipts']['retry-resume']['state']=='completed','explicit recovery')
        self.ready()
        self.service.request('POST','/v1/sessions/cr_seed/resume',{'request_id':'retry-resume'},202)
        self.assertEqual(self.status()['native_id'],self.native)
        self.assertEqual((self.repo / (self.native + '.requests')).read_text().splitlines(),['crash','pending','crash2'])
        self.prompt('after-retry','hello')
        self.wait(lambda:self.status()['receipts']['after-retry']['state']=='completed','work after retry')

    def test_recovery_preflight_distinguishes_empty_and_missing_history(self):
        self.seed(); self.start(); self.ready()
        path = Path(self.status()['native_path'])
        before = self.status()['last_sequence']
        self.service.request('GET','/v1/sessions/cr_seed/recovery',expected=401,token=None)
        self.assertEqual(self.service.request('GET','/v1/sessions/cr_seed/recovery')['status'],'ready')
        self.assertEqual(self.status()['last_sequence'],before)
        saved = path.read_bytes(); path.unlink()
        self.assertEqual(self.service.request('GET','/v1/sessions/cr_seed/recovery')['status'],'empty')
        path.write_bytes(saved)
        self.prompt('real-work','hello')
        self.wait(lambda:self.status()['receipts']['real-work']['state']=='completed','real context')
        self.service.stop(); path.unlink(); self.start()
        self.wait(lambda:self.status()['state']=='process_lost','missing native history')
        self.assertEqual(self.status()['startup_error'],'missing_history')
        self.assertEqual(self.service.request('GET','/v1/sessions/cr_seed/recovery')['status'],'missing')
        self.service.request('POST','/v1/sessions/cr_seed/resume',{'request_id':'no-replacement'},409)
        self.assertEqual(self.status()['native_id'],self.native)
        self.assertFalse(path.exists())
        self.assertTrue(self.service.records('cr_seed'))

    def test_an_agent_asleep_before_its_first_turn_starts_fresh(self):
        # A switch or project move starts an agent with no turn; Codex saves no chat until one runs. After its idle
        # sleep the next message started a fresh agent, not "process unavailable" forever.
        self.seed([("state", {"state": "sleeping"})]); Path(self.env["CLOUDROOM_CODEX_HOME"], "sessions", self.native + ".jsonl").unlink()
        self.start()
        self.wait(lambda: self.status()["state"] == "sleeping", "asleep before its first turn")
        self.prompt("first", "hello")
        self.wait(lambda: self.status()["receipts"]["first"]["state"] == "completed", "first turn on a fresh agent")
        self.assertNotEqual(self.status()["native_id"], self.native)
        self.service.stop(); self.start()
        self.prompt("second", "again")
        self.wait(lambda: self.status()["receipts"]["second"]["state"] == "completed", "the fresh agent resumes")

    def setup_agent(self, key):
        # #2628: a new agent and its first prompt; returns that prompt's state and the text each turn got.
        api, sid = self.service.request, "cr_" + key
        api("POST", "/v1/sessions", {"request_id": key, "harness": "codex", "model": "fixture"}, 202)
        api("POST", f"/v1/sessions/{sid}/prompts", {"request_id": key + "_first", "text": "hello"}, 202)
        sent = lambda: self.service.session(sid)["receipts"][key + "_first"]["state"]
        rollout = lambda: Path(self.service.session(sid)["native_path"]).read_text().splitlines()
        return sent, lambda: [json.loads(line)["text"] for line in rollout() if '"fixture": "turn"' in line]

    def test_a_sandboxs_first_agent_starts_once_its_setup_script_ran(self):
        status = self.state / "setup-status"; status.write_text("running (try 1 of 3)\n")
        self.start(); api = self.service.request
        sent, turns = self.setup_agent("wait"); time.sleep(1.5)
        # Not started, but its folder is there, and a Goal is tried again as while it wakes.
        self.assertEqual((self.service.session("cr_wait")["state"], sent()), ("pending", "accepted"))
        api("GET", "/v1/sessions/cr_wait/workspace")
        self.assertEqual(api("POST", "/v1/sessions/cr_wait/goal", {"request_id": "goal", "objective": "x"}, 409)["code"], "session_waking")
        # Reordering the follow-ups the app shows keeps the first prompt, which it hides, first.
        for key in ["one", "two"]: api("POST", "/v1/sessions/cr_wait/prompts", {"request_id": key, "text": key}, 202)
        api("POST", "/v1/sessions/cr_wait/reorder", {"request_id": "reorder", "order": ["two", "one"]}, 202)
        self.assertEqual(self.service.session("cr_wait")["queue"], ["wait_first", "two", "one"])
        # A side chat opened meanwhile starts at once, and the thread still waits.
        api("POST", "/v1/sessions", {"request_id": "side", "harness": "codex", "fork": {"session": "cr_wait", "fresh": True}}, 202)
        self.wait(lambda: self.service.session("cr_side")["state"] == "idle", "side chat at once")
        self.assertEqual(self.service.session("cr_wait")["state"], "pending")
        status.write_text("failed: exit code 1 (try 1 of 3; runs again on next wake)\n")
        self.wait(lambda: self.service.session("cr_wait")["receipts"]["one"]["state"] == "completed", "prompts after setup")
        [text, *rest] = turns()
        self.assertEqual(rest, ["two", "one"])
        self.assertIn("setup script failed: exit code 1 (try 1 of 3; runs again on next wake)\nRead", text)
        # A later agent in this sandbox never waits.
        status.write_text("running (try 2 of 3)\n"); sent, turns = self.setup_agent("later")
        self.wait(lambda: sent() == "completed", "a later agent at once"); self.assertEqual(turns(), ["hello"])

    def test_a_stop_or_close_ends_the_setup_wait_and_a_stop_its_first_prompt(self):
        (self.state / "setup-status").write_text("running (try 1 of 3)\n")
        self.start(); api = self.service.request
        self.setup_agent("closed"); api("POST", "/v1/sessions/cr_closed/close", {"request_id": "close"}, 202)
        self.wait(lambda: self.service.session("cr_closed")["state"] == "closed", "closed while waiting")
        sent, turns = self.setup_agent("stopped"); time.sleep(1.5)
        api("POST", "/v1/sessions/cr_stopped/prompts", {"request_id": "one", "text": "one"}, 202)
        # The Stop ends the first prompt, as it ends a first turn; a second one while the agent starts ends nothing.
        for key in ["stop", "stop2"]: api("POST", "/v1/sessions/cr_stopped/stop", {"request_id": key}, 202)
        self.wait(lambda: self.service.session("cr_stopped")["state"] == "idle", "started by the Stop")
        self.assertEqual((sent(), self.service.session("cr_stopped")["queue"]), ("interrupted", ["one"]))
        self.assertTrue(api("POST", "/v1/drain", {"hold": True})["drained"]); api("POST", "/v1/drain", {"hold": False})
        self.assertFalse([r for r in self.service.records("cr_closed") if r["kind"] == "harness"])
        # The app's next message goes first, before the follow-up the Stop held, then the switch.
        api("POST", "/v1/sessions/cr_stopped/prompts", {"request_id": "next", "text": "do Y instead"}, 202)
        api("POST", "/v1/sessions/cr_stopped/reorder", {"request_id": "reorder", "order": ["next"]}, 202)
        api("POST", "/v1/sessions/cr_stopped/resume", {"request_id": "resume"}, 202)
        self.wait(lambda: self.service.session("cr_stopped")["receipts"]["one"]["state"] == "completed", "the next message")
        [text, held] = turns()
        self.assertTrue(text.endswith("do Y instead") and "You started before the user's setup script finished." in text, text)
        self.assertEqual(held, "one")
        api("POST", "/v1/sessions", {"request_id": "switched", "continue_from": "cr_stopped", "harness": "codex"}, 202)

    def test_an_archive_during_the_setup_wait_ends_the_first_prompt_for_good(self):
        status = self.state / "setup-status"; status.write_text("running (try 1 of 3)\n")
        self.start(); sent, turns = self.setup_agent("archived"); time.sleep(1.5)
        # The website archives the sandbox and stops it, waiting or not. Later messages stay, as when a turn is cut off.
        self.service.request("POST", "/v1/sessions/cr_archived/prompts", {"request_id": "later", "text": "later"}, 202)
        self.service.request("POST", "/v1/drain?archive=true", {"hold": True})
        self.assertEqual((sent(), self.service.session("cr_archived")["queue"]), ("interrupted", ["later"]))
        # Restored and woken, it never runs that first prompt (a plain restart does: the test below).
        self.service.stop(); status.write_text("succeeded\n"); self.start()
        self.service.request("POST", "/v1/sessions/cr_archived/prompts", {"request_id": "next", "text": "next"}, 202)
        self.wait(lambda: self.service.session("cr_archived")["receipts"]["next"]["state"] == "completed", "a message after the restore")
        self.assertEqual(turns(), ["later", "next"])

    def test_the_setup_wait_outlasts_a_restart_until_10_minutes_after_the_script_began(self):
        status = self.state / "setup-status"; status.write_text("running (try 1 of 3)\n")
        self.start(); sent, turns = self.setup_agent("limit"); time.sleep(1.5)
        # Restarted 4 s before its limit: the start waits again, never fails, then goes with a note.
        self.service.stop(); began = time.time() - 596; os.utime(status, (began, began)); self.start(); time.sleep(1)
        self.assertEqual(sent(), "accepted")
        self.wait(lambda: sent() == "completed", "first prompt after the limit")
        self.assertIn("You started before the user's setup script finished.", turns()[0])

    def test_repeated_crash_does_not_loop(self):
        self.seed(); self.start(); self.ready()
        self.prompt("first", "crash")
        self.wait(lambda: (self.repo / "crash-ready").exists(), "first crash")
        self.prompt("second", "crash"); self.prompt("unrun", "hello")
        (self.repo / "release-crash").touch()
        self.wait(lambda: self.status()["receipts"]["unrun"]["state"] == "failed", "bounded recovery")
        self.assertEqual(self.status()["state"], "process_lost")
        time.sleep(.3)
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["first", "second"])
        self.assertEqual(len([r for r in self.service.records("cr_seed") if r["kind"] == "harness" and r["data"]["pid"] is not None]), 2)
        # A crash after the spent recovery is not a startup error, but an explicit resume still restarts it (#154).
        self.assertIsNone(self.status().get("startup_error"))
        self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id": "user-resume"}, 202)
        self.wait(lambda: self.status()["receipts"]["user-resume"]["state"] == "completed", "explicit resume after crash")
        self.assertEqual(self.status()["native_id"], self.native)
        self.prompt("after-resume", "hello")
        self.wait(lambda: self.status()["receipts"]["after-resume"]["state"] == "completed", "work after resume")
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["first", "second", "after-resume"])

    def test_replayed_resume_lifts_stop_unless_it_kept_the_pause(self):
        receipt = lambda request, command, state, data=None: ("receipt", {"request_id": request, "command": command, "input": data or {}, "state": state})
        # An older journal's resume has no `keep_paused` and still lifts Stop's pause on replay.
        self.seed([receipt("stop", "stop", "accepted"), receipt("stop", "stop", "completed"),
                   receipt("legacy", "resume", "accepted"), receipt("legacy", "resume", "completed")])
        self.start(); self.ready()
        self.assertFalse(self.status()["queue_paused"])
        self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id": "stop-2"}, 202)
        self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id": "kept", "keep_paused": True}, 202)
        self.service.stop(); (self.state / "snapshot.json").unlink(missing_ok=True); self.start(); self.ready()
        self.assertTrue(self.status()["queue_paused"])

    def test_close_during_resume_never_dispatches_queued_input(self):
        self.seed(); (self.repo / "hold-resume").touch(); self.start()
        self.wait(lambda: (self.repo / "resume-ready").exists(), "native resume gate")
        try:
            self.prompt("unrun", "hello")
            self.assertEqual(self.status()["queue"], ["unrun"])
            self.service.request("POST", "/v1/sessions/cr_seed/close", {"request_id": "close"}, 202)
        finally:
            (self.repo / "release-resume").touch()
        self.wait(lambda: self.status()["state"] == "closed", "close while resuming")
        self.assertEqual(self.status()["receipts"]["unrun"]["state"], "failed")
        self.assertFalse((self.repo / (self.native + ".requests")).exists())
        self.service.stop(); self.start()
        self.assertEqual(self.status()["state"], "closed")

    def test_queue_edit_retries_do_not_restore_old_input(self):
        self.seed(); self.start(); self.ready()
        self.service.request("POST", "/v1/sessions/cr_seed/stop", {"request_id":"pause"}, 202)
        self.prompt("pending", "old")
        edit = {"request_id":"edit", "target_request_id":"pending", "expected_revision":1, "text":"new", "reasoning":"low"}
        self.service.request("POST", "/v1/sessions/cr_seed/edit", edit, 202)
        self.service.request("POST", "/v1/sessions/cr_seed/edit", edit, 202)
        self.service.request("POST", "/v1/sessions/cr_seed/edit", {**edit,"request_id":"stale","text":"older"}, 409)
        self.prompt("pending", "old")
        self.assertEqual(self.status()["receipts"]["pending"]["input"]["text"], "old")
        self.assertEqual(self.status()["prompts"]["pending"]["input"]["text"], "new")
        self.service.stop(); self.start(); self.ready()
        self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id":"resume"}, 202)
        self.wait(lambda:self.status()["receipts"]["pending"]["state"] == "completed", "edited prompt")
        turns = [json.loads(line) for line in Path(self.status()["native_path"]).read_text().splitlines() if json.loads(line).get("fixture") == "turn"]
        self.assertEqual([(turn["text"],turn["reasoning"]) for turn in turns], [("new","low")])
        self.service.request("POST", "/v1/sessions/cr_seed/edit", {**edit,"request_id":"too-late","expected_revision":2}, 409)

    def test_an_effort_alone_runs_every_later_turn_and_keeps_the_model(self):
        self.seed([("receipt", {"request_id":"pick", "command":"model", "input":{"model":"fixture", "reasoning":"low"}, "state":"accepted"})])
        self.start(); self.ready()
        self.service.request("POST", "/v1/sessions/cr_seed/model", {"request_id":"effort", "reasoning":"max"}, 202)
        for turn in ("auto_wake", "notice_child"):
            self.prompt(turn, turn)
            self.wait(lambda:self.status()["receipts"][turn]["state"] == "completed", turn)
            self.service.stop(); self.start(); self.ready()
        turns = [json.loads(line) for line in Path(self.status()["native_path"]).read_text().splitlines()]
        self.assertEqual([turn["reasoning"] for turn in turns if turn.get("fixture") == "turn"], ["max", "max"])
        self.assertEqual(self.status()["receipts"]["effort"]["input"], {"model":"fixture", "reasoning":"max"})

    def test_a_speed_pick_runs_every_later_turn_and_reaches_codex(self):
        self.seed(); self.start(); self.ready()
        self.service.request("POST", "/v1/sessions/cr_seed/model", {"request_id":"speed", "service_tier":"fast"}, 202)
        for turn, own in (("auto_wake", {}), ("relay_agent", {"service_tier":"default"}), ("notice_child", {})):
            self.service.request("POST", "/v1/sessions/cr_seed/prompts", {"request_id":turn, "text":turn, **own}, 202)
            self.wait(lambda:self.status()["receipts"][turn]["state"] == "completed", turn)
            self.service.stop(); self.start(); self.ready()
        lines = [json.loads(line) for line in Path(self.status()["native_path"]).read_text().splitlines()]
        self.assertEqual([line["speed"] for line in lines if line.get("fixture") == "turn"], ["priority", "default", "priority"])
        # Codex's own thread has it too, for the goal turns it starts itself.
        self.assertEqual({line["speed"] for line in lines if line.get("fixture") == "settings"}, {"priority"})

    def test_rewind_blocks_dispatch_and_replays_replacement_once(self):
        self.seed(); self.start(); self.ready()
        self.prompt("original", "hello")
        self.wait(lambda: self.status()["receipts"]["original"]["state"] == "completed", "original")
        (self.repo / "hold-fork").touch()
        body = {"request_id": "rewind", "before": "original-turn", "replacement": {"request_id": "corrected", "text": "corrected"}}
        self.service.request("POST", "/v1/sessions/cr_seed/rewind", body, 202)
        self.wait(lambda: (self.repo / "fork-ready").exists(), "fork waiting")
        self.service.request("POST", "/v1/sessions/cr_seed/prompts", {"request_id": "racing", "text": "must not run"}, 409)
        self.assertEqual((self.repo / (self.native + ".requests")).read_text().splitlines(), ["original"])
        (self.repo / "release-fork").touch()
        self.wait(lambda: self.status()["receipts"].get("corrected", {}).get("state") == "completed", "replacement")
        forked = self.status()["native_id"]
        self.assertNotEqual(forked, self.native)
        self.service.request("POST", "/v1/sessions/cr_seed/rewind", body, 202)
        self.assertEqual((self.repo / (forked + ".requests")).read_text().splitlines(), ["corrected"])
        self.service.stop(); self.start()
        self.wait(lambda: self.status()["state"] == "idle", "resumed fork")
        self.assertEqual(self.status()["native_id"], forked)
        self.assertEqual((self.repo / (forked + ".requests")).read_text().splitlines(), ["corrected"])

    def test_the_apps_mark_on_a_first_message_makes_it_the_users_after_a_restart(self):
        # #5005: an app fork's first message keeps `first_<thread>`; only the app's header says the user typed it.
        self.seed(); self.start(); self.ready()
        self.prompt("first_kid", "hello")
        self.wait(lambda: self.status()["receipts"]["first_kid"]["state"] == "completed", "agent's first turn")
        self.assertNotIn("had_user_prompt", self.status())
        body = {"request_id": "fork_thr_x", "before": "first_kid-turn", "replacement": {"request_id": "first_thr_x", "text": "typed"}}
        self.service.request("POST", "/v1/sessions/cr_seed/rewind", body, 202, headers={"X-Cloudroom-Person": "1"})
        self.wait(lambda: self.status()["receipts"].get("first_thr_x", {}).get("state") == "completed", "user's first turn")
        self.service.stop(); self.start()
        self.wait(lambda: self.status()["state"] == "idle", "resumed")
        self.assertTrue(self.status()["had_user_prompt"])
        typed = {"request_id": "first_thr_y", "text": "typed"}
        self.service.request("POST", "/v1/sessions/cr_seed/prompts", typed, 202, headers={"X-Cloudroom-Person": "1"})
        self.assertTrue(self.status()["receipts"]["first_thr_y"]["input"]["person"])
        # The website's or app's mark on a child, launch or fork an unattended loop started.
        left = {"request_id": "sub_kid_p", "text": "go"}
        self.service.request("POST", "/v1/sessions/cr_seed/prompts", left, 202, headers={"X-Cloudroom-Unattended": "1"})
        self.assertTrue(self.status()["receipts"]["sub_kid_p"]["input"]["unattended"])

    def test_a_shared_child_of_an_unprompted_loop_thread_is_marked_at_its_start(self):
        # #5005: it stays unattended until a person writes to it, whoever they write to after.
        self.seed(); self.start(); self.ready()
        left = {"request_id": "sub_x_p", "text": "go"}
        self.service.request("POST", "/v1/sessions/cr_seed/prompts", left, 202, headers={"X-Cloudroom-Unattended": "1"})
        self.wait(lambda: self.status()["receipts"]["sub_x_p"]["state"] == "completed", "agent's first turn")
        for kid, marked in [("left", True), ("seen", None)]:
            self.service.request("POST", "/v1/sessions", {"request_id": kid, "parent_session": "cr_seed", "prompt": "hello"}, 202)
            self.assertEqual(self.service.session(f"cr_child_{kid}")["receipts"][f"child_{kid}"]["input"].get("unattended"), marked)
            self.service.request("POST", "/v1/sessions/cr_seed/prompts", {"request_id": "app_0123456789ab_1", "text": "hi"}, 202)

    def test_rewind_whose_agent_dies_never_blocks_the_thread(self):
        # #4166: the agent dies before answering the fork; the edit ends unknown and the thread is lost, never idle.
        self.seed(); self.start(); self.ready()
        self.prompt("original", "hello")
        self.wait(lambda: self.status()["receipts"]["original"]["state"] == "completed", "original")
        (self.repo / "crash-fork").touch()
        body = {"request_id": "rewind", "before": "original-turn", "replacement": {"request_id": "corrected", "text": "corrected"}}
        self.service.request("POST", "/v1/sessions/cr_seed/rewind", body, 202)
        self.wait(lambda: self.status()["receipts"]["rewind"]["state"] == "unknown_after_restart", "rewind ended")
        self.wait(lambda: self.status()["state"] == "process_lost", "lost")
        settled = [r["data"].get("state") for r in self.service.records("cr_seed") if r["kind"] == "rewind_failed"]
        self.assertEqual(settled, ["process_lost"])  # Never idle, even before the exit's own state (#4166).
        (self.repo / "crash-fork").unlink()
        self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id": "resume"}, 202)
        self.wait(lambda: self.status()["state"] == "idle", "resumed")
        self.assertEqual(self.status()["native_id"], self.native)
        self.prompt("after", "hello again")
        self.wait(lambda: self.status()["receipts"]["after"]["state"] == "completed", "next turn")

    def test_a_rewind_a_crash_cut_off_ends_at_the_restart(self):
        # #5304: no rewind runs after a restart; one left open refused every command and held every drain for good.
        self.seed(); self.start(); self.ready()
        self.prompt("original", "hello")
        self.wait(lambda: self.status()["receipts"]["original"]["state"] == "completed", "original")
        (self.repo / "hold-fork").touch()
        body = {"request_id": "rewind", "before": "original-turn", "replacement": {"request_id": "corrected", "text": "corrected"}}
        self.service.request("POST", "/v1/sessions/cr_seed/rewind", body, 202)
        self.wait(lambda: (self.repo / "fork-ready").exists(), "fork waiting")
        self.assertFalse(self.service.request("POST", "/v1/drain", {"hold": True})["drained"], "a live rewind holds")
        self.service.stop(crash=True); (self.repo / "hold-fork").unlink(); self.start()
        self.assertEqual((self.status()["state"], self.status()["receipts"]["rewind"]["state"]), ("process_lost", "unknown_after_restart"))
        self.assertTrue(self.service.request("POST", "/v1/drain", {"hold": True})["drained"])
        self.service.request("POST", "/v1/drain", {"hold": False})
        self.service.request("POST", "/v1/sessions/cr_seed/resume", {"request_id": "resume"}, 202)
        self.ready()
        self.prompt("after", "hello again")
        self.wait(lambda: self.status()["receipts"]["after"]["state"] == "completed", "next turn")
        self.assertNotIn("corrected", self.status()["receipts"])  # The edit never ran, so nothing runs twice.

    def test_antigravity_lists_models_its_saved_list_lacks(self):
        # #3350: the sign-in sandbox saved only Hydrogen; this login's CLI also offers Neon.
        agy_home = self.root / "home" / ".gemini" / "antigravity-cli"
        agy_home.mkdir(parents=True)
        (agy_home / "cloudroom-models").write_text("gemini-4-hydrogen\tGemini 4 Hydrogen\tlow,high\tlow\n")
        agy = self.root / "home" / ".local" / "bin" / "agy"
        agy.parent.mkdir(parents=True)
        agy.write_text("#!/bin/sh\nprintf 'gemini-4-neon-low\\tN\\ngemini-4-neon-high\\tN\\ngemini-4-hydrogen-medium\\tH\\n'\n")
        agy.chmod(0o755)
        self.start()
        harness = next(h for h in self.service.request("GET", "/v1/capabilities")["harnesses"] if h["id"] == "antigravity")
        self.assertEqual([(m["model"], m["reasoning_levels"]) for m in harness["models"]],
                         [("gemini-4-hydrogen", ["low", "high"]), ("gemini-4-neon", ["low", "high"])])

    def fake_agy(self, usage=()):
        """`agy acp`. The `offline` file counts the next chats opened without a model list, as when Google is unreachable."""
        home = self.root / "home"
        log = self.root / "agy-prompts.jsonl"
        fail_next = self.root / "fail-next-start"
        (home / ".local" / "bin").mkdir(parents=True, exist_ok=True)
        (home / ".gemini" / "antigravity-cli" / "conversations").mkdir(parents=True, exist_ok=True)
        agy = home / ".local" / "bin" / "agy"
        agy.write_text(f"""#!{sys.executable}
import json, os, pathlib, sys, time, uuid
fail, offline = pathlib.Path({str(fail_next)!r}), pathlib.Path({str(self.root / "offline")!r})
if fail.exists():
    fail.unlink()
    if fail.with_suffix(".kill").exists():  # #4166: the live agent dies while its replacement starts.
        os.kill(int(fail.with_suffix(".pid").read_text()), 9); time.sleep(1)
    sys.exit(1)
fail.with_suffix(".pid").write_text(str(os.getpid()))
sid = str(uuid.uuid4())
usage = {usage!r}
n = 0
for line in sys.stdin:
    ask = json.loads(line)
    if "id" not in ask: continue
    method = ask["method"]
    if method == "initialize":
        result = {{"protocolVersion": 1, "agentCapabilities": {{"loadSession": True}}}}
    elif method in ("session/new", "session/resume"):
        sid, left = ask["params"].get("sessionId", sid), int(offline.read_text()) if offline.exists() else 0
        if left: offline.write_text(str(left - 1))
        result = {{"sessionId": sid, "configOptions": [] if left else [{{"id": "model", "currentValue": "gemini-4-neon"}}]}}
    elif method == "session/prompt":
        n += 1
        text = "".join(p.get("text", "") for p in ask["params"]["prompt"] if p.get("type") == "text")
        open({str(log)!r}, "a").write(json.dumps({{"sid": sid, "text": text}}) + "\\n")
        if n <= len(usage):
            update = {{"sessionUpdate": "usage_update", "used": usage[n - 1], "size": 1_048_576}}
            print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"sessionId": sid, "update": update}}}}), flush=True)
        print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"sessionId": sid, "update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": f"reply-{{n}}"}}}}}}}}), flush=True)
        result = {{"stopReason": "end_turn"}}
    else:
        result = {{}}
    print(json.dumps({{"jsonrpc": "2.0", "id": ask["id"], "result": result}}), flush=True)
""")
        agy.chmod(0o755)
        return log, fail_next

    def test_antigravity_sends_instructions_once_until_compaction(self):
        log, _ = self.fake_agy(usage=(520_000, 519_000, 32_000))
        self.start()
        self.service.request("POST", "/v1/sessions", {"request_id": "agy", "harness": "antigravity", "system_prompt": "Be terse."}, 202)
        for key in ("first", "second", "third", "restored", "next", "compact", "after"):
            path, body = ("compact", {}) if key == "compact" else ("prompts", {"text": key})
            self.service.request("POST", f"/v1/sessions/cr_agy/{path}", {"request_id": key, **body}, 202)
            self.wait(lambda: self.service.session("cr_agy")["receipts"][key]["state"] == "completed", key)
        first, second, third, restored, following, compact, after = [json.loads(line)["text"] for line in log.read_text().splitlines()]
        for prompt in (first, restored, after):
            self.assertIn("[Cloudroom system prompt]\nBe terse.", prompt)
        self.assertEqual([second, third, following, compact], ["second", "third", "next", "/compact"])

    def test_antigravity_waits_for_google_and_keeps_queued_messages(self):
        self.fake_agy()
        offline = self.root / "offline"
        self.env["CLOUDROOM_TEST_RPC_TIMEOUT_MS"] = "2000"  # Gives up after 4 s instead of 60.
        state = lambda: self.service.session("cr_agy")
        send = lambda key: self.service.request("POST", "/v1/sessions/cr_agy/prompts", {"request_id": key, "text": key}, 202)
        offline.write_text("1"); self.start()
        self.service.request("POST", "/v1/sessions", {"request_id": "agy", "harness": "antigravity", "model": "gemini-4-neon"}, 202)
        send("first")
        until(lambda: state()["receipts"]["first"]["state"] == "completed", "a late model list", 20)
        (self.root / "home/.gemini/antigravity-cli/conversations" / f"{state()['native_id']}.db").touch()
        self.service.stop(); offline.write_text("99"); self.start(); send("kept")
        until(lambda: state().get("startup_error") == "startup_timeout", "Google stays unreachable", 20)
        # Core reports the timeout before the old process exits. Resume needs it gone.
        pids = lambda: [r["data"]["pid"] for r in self.service.records("cr_agy") if r["kind"] == "harness"]
        until(lambda: pids()[-1] is None, "timed-out Antigravity process exited", 20)
        self.assertEqual(state()["queue"], ["kept"])
        offline.unlink()
        self.service.request("POST", "/v1/sessions/cr_agy/resume", {"request_id": "again"}, 202)
        until(lambda: state()["receipts"]["kept"]["state"] == "completed", "the kept message", 20)

    def test_acp_rewind_restarts_with_prior_transcript(self):
        log, fail_next = self.fake_agy()
        self.start()
        self.service.request("POST", "/v1/sessions", {"request_id": "agy1", "harness": "antigravity"}, 202)
        sid = "cr_agy1"
        state = lambda: self.service.session(sid)
        until(lambda: state()["state"] == "idle", "antigravity start", 20)
        self.assertTrue(state()["capabilities"]["rewind"])
        original = state()["native_id"]
        for req, text in [("t1", "first question"), ("t2", "second question")]:
            self.service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": req, "text": text}, 202)
            until(lambda: state()["state"] == "idle" and state()["receipts"][req]["state"] == "completed", req, 20)
        # Rewind before turn 2: fresh ACP session receives turn 1's transcript + edited turn 2.
        self.service.request("POST", f"/v1/sessions/{sid}/rewind", {"request_id": "rw1", "before": "t2", "replacement": {"request_id": "t2_edit", "text": "edited second"}}, 202)
        until(lambda: state()["state"] == "idle" and state()["receipts"].get("t2_edit", {}).get("state") == "completed", "acp rewind t2", 20)
        second_native = state()["native_id"]
        self.assertNotEqual(second_native, original)
        entries = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual(entries[-1]["sid"], second_native)
        self.assertIn("first question", entries[-1]["text"])
        self.assertIn("reply-1", entries[-1]["text"])
        self.assertIn("conversation-history.md", entries[-1]["text"])
        self.assertIn("edited second", entries[-1]["text"])
        self.assertNotIn("second question", entries[-1]["text"])
        # Rewind before turn 1: fresh ACP session starts clean with no prior history note.
        self.service.request("POST", f"/v1/sessions/{sid}/rewind", {"request_id": "rw2", "before": "t1", "replacement": {"request_id": "t1_edit", "text": "edited first"}}, 202)
        until(lambda: state()["state"] == "idle" and state()["receipts"].get("t1_edit", {}).get("state") == "completed", "acp rewind t1", 20)
        third_native = state()["native_id"]
        self.assertNotIn(third_native, (original, second_native))
        entries = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual(entries[-1]["sid"], third_native)
        self.assertIn("edited first", entries[-1]["text"])
        self.assertNotIn("conversation-history.md", entries[-1]["text"])
        self.assertNotIn("first question", entries[-1]["text"])
        # Unknown checkpoint fails cleanly without losing the session.
        self.service.request("POST", f"/v1/sessions/{sid}/rewind", {"request_id": "rw_bad", "before": "no-such-turn", "replacement": {"request_id": "bad_edit", "text": "nope"}}, 202)
        until(lambda: state()["state"] == "idle" and state()["receipts"].get("rw_bad", {}).get("state") == "failed", "bad checkpoint", 20)
        self.assertEqual(state()["native_id"], third_native)
        # Replacement crashing on start fails cleanly (idle + no orphan history file) and keeps the live session usable.
        self.service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "t2_after", "text": "second after reset"}, 202)
        until(lambda: state()["state"] == "idle" and state()["receipts"]["t2_after"]["state"] == "completed", "t2_after", 20)
        fail_next.write_text("1")
        self.service.request("POST", f"/v1/sessions/{sid}/rewind", {"request_id": "rw_crash", "before": "t2_after", "replacement": {"request_id": "crash_edit", "text": "never sent"}}, 202)
        until(lambda: state()["state"] == "idle" and state()["receipts"].get("rw_crash", {}).get("state") == "failed", "crash on start", 20)
        self.assertEqual(state()["native_id"], third_native)
        self.assertFalse((self.repo / ".cloudroom" / "attachments" / "rw_crash").exists())
        self.service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "t3_ok", "text": "still alive"}, 202)
        until(lambda: state()["state"] == "idle" and state()["receipts"]["t3_ok"]["state"] == "completed", "after failed rewind", 20)
        self.assertEqual(state()["native_id"], third_native)
        # #4166: the agent dies, then its replacement fails: the edit ends and the thread stays lost, not stuck on it.
        fail_next.write_text("1"); fail_next.with_suffix(".kill").touch()
        self.service.request("POST", f"/v1/sessions/{sid}/rewind", {"request_id": "rw_lost", "before": "t3_ok", "replacement": {"request_id": "lost_edit", "text": "never sent"}}, 202)
        until(lambda: state()["receipts"]["rw_lost"]["state"] == "failed", "orphaned rewind", 20)
        self.assertEqual(state()["state"], "process_lost")
        refused = self.service.request("POST", f"/v1/sessions/{sid}/resume", {"request_id": "after_lost"}, 409)
        self.assertIn("saved conversation", refused["error"])  # This fake agent can't resume; no longer the rewind.

    def test_a_failed_agent_left_mid_close_never_holds_the_drain_after_a_restart(self):
        # #5304: a close (Teleport to Local's) whose agent exit was never confirmed, and that process is gone now.
        dead = subprocess.Popen(["true"]); dead.wait()
        close = {"request_id": "close_1", "command": "close", "input": {}, "state": "accepted"}
        self.seed([("harness", {"pid": dead.pid}), ("receipt", close), ("state", {"state": "failed", "reason": "x"})])
        self.start()
        self.assertEqual((self.status()["state"], self.status()["native_id"]), ("failed", self.native))
        self.assertTrue(self.service.request("POST", "/v1/drain", {"hold": True})["drained"], "its old PID is cleared")
        self.service.request("POST", "/v1/drain", {"hold": False})

    def test_reused_pid_never_kills_unrelated_process(self):
        sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", self.env["CLOUDROOM_CODEX_BINARY"]],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            self.seed([("harness", {"pid": sleeper.pid})])
            self.start()
            self.wait(lambda: self.status()["state"] in ["idle", "process_lost"], "reconciliation")
            self.assertIsNone(sleeper.poll(), "unrelated process was killed by a command-text match")
            self.assertEqual(self.status()["state"], "process_lost", "unknown ownership must not launch a replacement")
        finally:
            if sleeper.poll() is None:
                sleeper.kill()
            sleeper.wait()


def progress_checks(service, root):
    sid = service.request("POST", "/v1/sessions", {"request_id": "ordering"}, 202)["session_id"]
    until(lambda: service.session(sid)["state"] == "idle", "ordering session")
    for text in ["reply-first", "finish-first", "events-first", "reject"]:
        expected = "failed" if text == "reject" else "completed"
        service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": text, "text": text}, 202)
        until(lambda: service.session(sid)["state"] == "idle" and service.session(sid)["receipts"][text]["state"] == expected, text)
        time.sleep(.1)  # Let a trailing RPC acknowledgement arrive after completion.
        assert service.session(sid)["receipts"][text]["state"] == expected
        dashboard = service.request("GET", "/v1/dashboard")
        summary = next(s for s in dashboard["sessions"] if s["id"] == sid)
        assert summary["state"] == ("failed" if expected == "failed" else "waiting")
        assert isinstance(summary["lastActivity"], int)
        assert summary["model"] == service.env["CLOUDROOM_MODEL"]
        running = [r for r in service.records(sid) if r["kind"] == "state" and r["data"].get("state") == "running" and r["data"].get("request_id") == text]
        assert len(running) == (0 if text == "reject" else 1), "turn progress was recorded more than once"
    service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "late", "text": "late-reject"}, 202)
    until(lambda: (root / "repo/reject-ready").exists(), "pending rejection")
    try:
        service.request("POST", f"/v1/sessions/{sid}/close", {"request_id": "close"}, 202)
    finally:
        (root / "repo/release-reject").touch()
    try:
        until(lambda: service.session(sid)["receipts"]["late"]["state"] == "failed", "late rejection delivered", 3)
        assert service.session(sid)["state"] == "closing"
    finally:
        (root / "repo/finish-reject").touch()
    until(lambda: service.session(sid)["state"] == "closed", "close despite late rejection")
    states = [r["data"]["state"] for r in service.records(sid) if r["kind"] == "state"]
    assert "idle" not in states[states.index("closing"):], "late reply reopened a closing session"


def session_checks(service, root):
    """Additional API checks run by core_e2e.py --fixture with disposable PostgreSQL."""
    progress_checks(service, root)
    ids = []
    for key in ["fixture-a", "fixture-b", "fixture-third"]:
        sid = service.request("POST", "/v1/sessions", {"request_id": key}, 202)["session_id"]
        until(lambda: service.session(sid)["state"] == "idle", "fixture start")
        ids.append(sid)
    a, b, third = ids
    native_a = service.session(a)["native_id"]
    repo = root / "repo"
    until(lambda: service.session(a)["native_offset"] > 0, "initial native tail")
    connection, response = service.stream(a, service.session(a)["last_sequence"])
    try:
        service.request("POST", f"/v1/sessions/{a}/prompts", {"request_id": "delay", "text": "delay"}, 202)
        # The harness emits nothing until released: only the durable acceptance can wake SSE.
        event = next_event(response)
        assert event["kind"] == "receipt" and event["data"]["request_id"] == "delay"
        assert event["data"]["state"] == "accepted"
    finally:
        (repo / "release").write_text("release")
        response.close(); connection.close()
    until(lambda: service.session(a)["state"] == "idle", "delayed fixture completion")
    for sid in ids:
        service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "hold", "text": "hold"}, 202)
    ticks = [repo / (service.session(sid)["native_id"] + ".ticks") for sid in ids]
    until(lambda: all(service.session(sid)["state"] == "running" for sid in ids)
          and all(path.exists() for path in ticks), "three concurrent turns")
    before = [path.read_text() for path in ticks]
    until(lambda: all(path.read_text() != value for path, value in zip(ticks, before)), "all three tools progress")
    service.request("POST", f"/v1/sessions/{b}/stop", {"request_id": "stop-b"}, 202)
    until(lambda: service.session(b)["state"] == "idle", "stopped peer remains open")
    service.request("POST", f"/v1/sessions/{third}/close", {"request_id": "close-third"}, 202)
    until(lambda: service.session(third)["state"] == "closed", "third session closed")
    tick_a = repo / (native_a + ".ticks")
    until(tick_a.exists, "active peer tool")
    close = {"request_id": "close-b"}
    service.request("POST", f"/v1/sessions/{b}/close", close, 202)
    until(lambda: service.session(b)["state"] == "closed" and service.session(b)["receipts"]["close-b"]["state"] == "completed", "idle session close")
    service.request("POST", f"/v1/sessions/{b}/close", close, 202)
    service.request("POST", f"/v1/sessions/{b}/prompts", {"request_id": "after-close", "text": "no"}, 409)
    c = service.request("POST", "/v1/sessions", {"request_id": "freed"}, 202)["session_id"]
    until(lambda: service.session(c)["state"] == "idle", "new session alongside existing peer")
    native_c = service.session(c)["native_id"]
    service.request("POST", f"/v1/sessions/{c}/prompts", {"request_id": "hold", "text": "hold"}, 202)
    tick_c = repo / (native_c + ".ticks")
    until(tick_c.exists, "close target tool")
    pid_c = int((repo / (native_c + ".pid")).read_text())
    service.request("POST", f"/v1/sessions/{c}/close", {"request_id": "close-active"}, 202)
    until(lambda: service.session(c)["state"] == "closed" and service.session(c)["receipts"]["close-active"]["state"] == "completed", "active close")
    before_a, before_c = tick_a.read_text(), tick_c.read_text()
    time.sleep(.4)
    assert tick_c.read_text() == before_c and tick_a.read_text() != before_a
    assert not Path(f"/proc/{pid_c}").exists(), "close left the target tool alive"
    assert service.session(a)["native_id"] == native_a
    service.stop()
    before_a = tick_a.read_text()
    time.sleep(.3)
    assert tick_a.read_text() == before_a, "tool kept writing after core shutdown"
    service.start()
    assert service.session(c)["state"] == "closed"
    assert service.request("POST", f"/v1/sessions/{c}/close", {"request_id": "close-active"}, 202)["receipt"]["state"] == "completed"
    until(lambda: service.session(a)["state"] == "idle", "peer resumes after graceful shutdown")
    assert service.session(a)["native_id"] == native_a
    service.request("POST", f"/v1/sessions/{a}/close", {"request_id": "close-resumed"}, 202)
    until(lambda: service.session(a)["state"] == "closed", "resumed peer closed")
    queue_and_recovery_checks(service, root)


def queue_and_recovery_checks(service, root):
    """Ordered queued delivery, safe retries, and crash-resume of a running session."""
    repo = root / "repo"
    release = repo / "release"
    if release.exists():
        release.unlink()
    sid = service.request("POST", "/v1/sessions", {"request_id": "queueing"}, 202)["session_id"]
    until(lambda: service.session(sid)["state"] == "idle", "queue session start")
    # Hold the first turn open, then queue two more prompts while busy.
    service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "q1", "text": "delay"}, 202)
    until(lambda: service.session(sid)["state"] == "starting_turn", "first turn in flight")
    for key in ["q2", "q3"]:
        r = service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": key, "text": key}, 202)
        assert r["receipt"]["state"] == "accepted", r
    assert service.session(sid)["queue"] == ["q2", "q3"], service.session(sid)["queue"]
    # A sandbox host may stop the machine only after Core drains; a turn in flight refuses it.
    assert service.request("POST", "/v1/drain", {"hold": True}, 200)["drained"] is False
    # Retrying a queued id is idempotent; conflicting content is rejected.
    service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "q2", "text": "q2"}, 202)
    service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "q2", "text": "different"}, 409)
    release.write_text("go")
    for key in ["q1", "q2", "q3"]:
        until(lambda k=key: service.session(sid)["receipts"][k]["state"] == "completed", f"{key} completed")
    until(lambda: service.session(sid)["state"] == "idle", "queue drained")
    assert service.request("POST", "/v1/drain", {"hold": True}, 200)["drained"] is True
    service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "while-draining", "text": "x"}, 409)
    service.request("POST", "/v1/drain", {"hold": False}, 200)
    order = [r["data"]["request_id"] for r in service.records(sid)
             if r["kind"] == "state" and r["data"].get("state") == "starting_turn"]
    assert order == ["q1", "q2", "q3"], order

    # A deliberately closed session must never be revived by recovery.
    closed = service.request("POST", "/v1/sessions", {"request_id": "closed-keep"}, 202)["session_id"]
    until(lambda: service.session(closed)["state"] == "idle", "closable session")
    service.request("POST", f"/v1/sessions/{closed}/close", {"request_id": "shut"}, 202)
    until(lambda: service.session(closed)["state"] == "closed", "closed before crash")

    # Crash with an in-flight turn and a never-dispatched queued prompt.
    native = service.session(sid)["native_id"]
    selected_model = service.session(sid)["receipts"]["queueing"]["model"]
    assert selected_model and selected_model != "resumed-fixture"
    release.unlink()
    service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "held", "text": "delay"}, 202)
    until(lambda: service.session(sid)["state"] == "starting_turn", "held turn in flight")
    service.request("POST", f"/v1/sessions/{sid}/prompts", {"request_id": "pending", "text": "pending"}, 202)
    assert service.session(sid)["queue"] == ["pending"]
    before = service.records(sid)
    service.stop(crash=True)
    release.write_text("go")  # reconcile must have killed the orphan before this frees it
    service.env["CLOUDROOM_MODEL"] = "resumed-fixture"
    service.start()
    # The Cloudroom session and native identity survive; history is append-only.
    until(lambda: service.session(sid)["state"] == "idle", "resumed after crash", 30)
    assert service.session(sid)["native_id"] == native
    summary = next(s for s in service.request("GET", "/v1/dashboard")["sessions"] if s["id"] == sid)
    # Saved selections survive deployment-default changes; the dashboard must agree.
    assert summary["model"] == selected_model
    assert service.records(sid)[:len(before)] == before, "history changed across restart"
    # The uncertain in-flight turn is not resent; the queued prompt is delivered.
    assert service.session(sid)["receipts"]["held"]["state"] == "unknown_after_restart"
    until(lambda: service.session(sid)["receipts"]["pending"]["state"] == "completed", "queued work survives restart")
    assert service.session(closed)["state"] == "closed", "recovery revived a closed session"


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "app-server":
        codex()
    else:
        unittest.main()
