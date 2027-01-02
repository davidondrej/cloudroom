"""Browser-facing preview regressions. Real HTTP/Unix sockets; no SSH or production access."""
import base64
import concurrent.futures
import contextlib
import ctypes
import hashlib
from http.server import BaseHTTPRequestHandler
import http.client
import importlib.util
import io
import json
from pathlib import Path
import os
import plistlib
import socket
import socketserver
import subprocess
import shutil
import sys
import tarfile
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock
import uuid
from xml.etree import ElementTree

spec = importlib.util.spec_from_file_location('preview', Path(__file__).parents[1] / 'src/preview/client.py')
preview = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preview)


class App(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        pass

    def do_HEAD(self):
        if self.path == '/slow':
            time.sleep(3)
        self.send_response(405)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        if self.path == '/events':
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Connection', 'close')
            self.end_headers()
            for n in range(3):
                self.wfile.write(f'data: {n}\n\n'.encode()); self.wfile.flush(); time.sleep(.03)
        else:
            self.send_response(200)
            self.send_header('Content-Length', '2')
            self.end_headers(); self.wfile.write(b'ok')

    def do_POST(self):
        data = self.rfile.read(int(self.headers['Content-Length']))
        self.send_response(200)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers(); self.wfile.write(data)


if hasattr(socketserver, 'ThreadingUnixStreamServer'):  # Windows' Python has no Unix sockets.
    class UnixServer(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True


@unittest.skipIf(sys.platform == 'win32', 'Unix sockets')
class PreviewTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='cr-preview-', dir='/tmp')
        self.addCleanup(self.directory.cleanup)
        sock = Path(self.directory.name) / 'upstream.sock'
        self.upstream = UnixServer(str(sock), App)
        self.tunnel = SimpleNamespace(socket_path=sock, generation='test-generation', closed=False, reuse=True, relay=False, probe=None,
            process=SimpleNamespace(poll=lambda: None), connections=set(), connections_lock=threading.Lock())
        self.server = preview.Server(('127.0.0.1', 0), preview.Proxy)
        self.server.authority = f'p3000-test.localhost:{self.server.server_port}'
        self.server.tunnel = self.tunnel
        self.tunnel.server, self.tunnel.servers = self.server, [self.server]
        for server in [self.upstream, self.server]:
            threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .01}, daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)

    def request(self, method='GET', path='/', headers=None, body=None):
        with contextlib.closing(http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)) as connection:
            connection.request(method, path, body=body, headers={'Host': self.server.authority, **(headers or {})})
            response = connection.getresponse()
            return response.status, response.getheaders(), response.read()

    def test_browser_path_streaming_upload_and_readiness(self):
        self.assertTrue(preview.Tunnel.healthy(self.tunnel)[0])  # HEAD 405 still proves transport works.
        self.assertEqual(self.request()[2], b'ok')
        self.assertEqual(self.request('GET', '/events')[2], b'data: 0\n\ndata: 1\n\ndata: 2\n\n')
        body = b'x' * 131072
        self.assertEqual(self.request('POST', '/', body=body)[2], body)
        self.assertIn(('Content-Security-Policy', "frame-ancestors 'self'"), self.request()[1])
        # A browser connection keeps one tunnel for its next requests, not one per dev module (#2428), unless an older
        # Core would count only the tunnel's first request as activity.
        for reuse, tunnels in [(True, 1), (False, 3)]:
            self.tunnel.reuse = reuse
            with mock.patch.object(preview.Upstream, 'connect', autospec=True, side_effect=preview.Upstream.connect) as connect, \
                    contextlib.closing(http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)) as connection:
                for _ in range(3):
                    connection.request('GET', '/', headers={'Host': self.server.authority})
                    self.assertEqual(connection.getresponse().read(), b'ok')
                self.assertEqual(connect.call_count, tunnels)

    def test_host_origin_and_websocket_requests_are_private(self):
        for headers in [
            {'Host': 'attacker.example'}, {'Origin': 'https://attacker.example'},
            {'Upgrade': 'websocket'},
            {'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe'},
        ]:
            self.assertEqual(self.request(headers=headers)[0], 403)
        # Only a plain loopback visit learns the preview's address (#1879).
        loopback = f'127.0.0.1:{self.server.server_port}'
        status, _, body = self.request(headers={'Host': loopback})
        self.assertEqual(status, 403); self.assertIn(f'http://{self.server.authority}/', body.decode())
        for headers in [{'Host': 'attacker.example'}, {'Host': loopback, 'Origin': 'https://attacker.example'}]:
            self.assertNotIn(self.server.authority, self.request(headers=headers)[2].decode())
        self.assertEqual(self.request(headers={'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document'})[0], 200)
        self.assertEqual(self.request('POST', '/', headers={'Transfer-Encoding': 'chunked'})[0], 411)

    def test_healthy_upstream_does_not_hide_broken_local_proxy(self):
        with contextlib.closing(preview.Upstream(self.tunnel.socket_path)) as connection:
            connection.request('HEAD', '/')
            self.assertEqual(connection.getresponse().status, 405)
        self.server.RequestHandlerClass = App
        self.assertFalse(preview.Tunnel.healthy(self.tunnel)[0])

    def test_another_app_on_ipv6_loopback_moves_the_preview(self):
        # Browsers try ::1 first for *.localhost, so an app there would get the preview's browser traffic (#837).
        with socket.socket(socket.AF_INET6) as other:
            other.bind(('::1', 0)); other.listen(1)
            self.tunnel.process.stderr, self.tunnel.stderr = io.BytesIO(), bytearray()
            preview.Tunnel.listen(self.tunnel, 3000, 'abcdef0123456789', other.getsockname()[1])
            for server in self.tunnel.servers:
                self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
            port = self.tunnel.server.server_port
            self.assertNotEqual(port, other.getsockname()[1])
            for host in ['127.0.0.1', '::1']:
                with contextlib.closing(http.client.HTTPConnection(host, port, timeout=5)) as connection:
                    connection.request('GET', '/', headers={'Host': self.tunnel.server.authority})
                    self.assertEqual(connection.getresponse().read(), b'ok')
            self.assertTrue(preview.Tunnel.healthy(self.tunnel)[0])
            self.tunnel.servers[1].RequestHandlerClass = App  # A broken IPv6 listener is not ready.
            self.assertFalse(preview.Tunnel.healthy(self.tunnel)[0])

    def test_slow_http_does_not_block_other_browser_requests(self):
        with concurrent.futures.ThreadPoolExecutor() as pool:
            slow = pool.submit(self.request, 'HEAD', '/slow')
            started = time.monotonic()
            self.assertEqual(self.request()[2], b'ok')
            self.assertLess(time.monotonic() - started, 2)
            self.assertEqual(slow.result()[0], 405)


class Json(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        echo = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        body = json.dumps({'echo': echo}).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(body) + ('cut' in echo)))  # A `cut` answer ends one byte early.
        self.end_headers(); self.wfile.write(body)


class ControlTests(unittest.TestCase):
    def control_url(self):
        server = socketserver.ThreadingTCPServer(('127.0.0.1', 0), Json)
        threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .01}, daemon=True).start()
        self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        return f'http://127.0.0.1:{server.server_address[1]}'

    def test_control_requests_reach_the_website_and_core(self):
        # Every website and core call goes through control(); nothing else in the helper may take its name.
        url = self.control_url() + '/api/desktop/sandboxes'
        self.assertEqual(preview.control(url, {'action': 'awake'}, 'POST', {}), {'echo': {'action': 'awake'}})
        with self.assertRaises(OSError):  # A cut-off answer is a network failure, retried (#2059).
            preview.control(url, {'cut': True}, 'POST', {})

    def test_deep_json_is_a_bad_response_not_a_helper_crash(self):
        # Deeply nested JSON (fuzzed: 993 arrays) raises RecursionError, not ValueError; how deep depends on the stack.
        fake = mock.Mock(dumps=json.dumps, loads=mock.Mock(side_effect=RecursionError))
        with mock.patch.object(preview, 'json', fake), self.assertRaisesRegex(ValueError, 'too deeply nested'):
            preview.control(self.control_url() + '/api/desktop/sandboxes', {'action': 'awake'}, 'POST', {})

    def test_malformed_sandbox_entries_do_not_crash_the_helper(self):
        account = str(uuid.uuid4())
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(preview.AWAKE, {
                'at': 0.0, 'checked': 0.0, 'key': None, 'list': [], 'blocked': 0}), \
                mock.patch.dict(preview.PROBLEMS, {}, clear=True):
            connection = Path(folder) / 'connection.json'
            connection.write_text(json.dumps({'account': {'id': account}, 'sandboxToken': 'sandbox-token', 'url': ''}))
            connection.chmod(0o600)
            config = {'connectionFile': str(connection), 'binding': ['', account], 'ownThreads': True}
            malformed = [
                {'origin': 1, 'token': 'token', 'thread': 'thr_test'},
                {'origin': 'http://127.0.0.1:9', 'token': 1, 'thread': 'thr_test'},
                {'origin': 'http://127.0.0.1:9', 'token': 'token', 'thread': []},
            ]
            for entry in malformed:
                with self.subTest(entry=entry), mock.patch.object(preview, 'control', return_value={'sandboxes': [entry]}):
                    preview.AWAKE.update(at=0.0, key=None)
                    self.assertEqual(preview.cores(config), [])


class PushTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, self.folder)
        for patch in (mock.patch.dict(preview.AWAKE, {'at': 0.0, 'checked': 0.0, 'key': None, 'list': [], 'seen': 0.0, 'told': 0.0, 'online': None, 'push': None, 'live': False}),
                      mock.patch.dict(preview.PROBLEMS, {}, clear=True), mock.patch.object(preview, 'dark_wake', return_value=False)):
            patch.start(); self.addCleanup(patch.stop)
        account = str(uuid.uuid4())
        connection = self.folder / 'connection.json'
        connection.write_text(json.dumps({'account': {'id': account}, 'sandboxToken': 'desktop-token', 'url': ''})); connection.chmod(0o600)
        self.config = {'connectionFile': str(connection), 'binding': ['', account], 'device': 'd' * 32}
        (self.folder / 'cloudroom-preview').mkdir()

    def until(self, done):
        end = time.monotonic() + 10
        while not done():
            self.assertLess(time.monotonic(), end, 'timed out')
            time.sleep(.01)

    def test_the_relays_line_finds_a_restarted_sandbox_at_once_and_a_dropped_one_restores_the_minute_check(self):
        relay, folder = socket.create_server(('127.0.0.1', 0)), self.folder / 'cloudroom-preview'
        self.addCleanup(relay.close); relay.settimeout(10)
        push = {'url': f'http://127.0.0.1:{relay.getsockname()[1]}/api/helper-events', 'recheck_ms': 600_000}
        answer = {'sandboxes': [{'origin': 'http://127.0.0.1:9', 'token': 'before', 'thread': 'thr_a'}], 'recheck_ms': 60_000, 'push': push}
        tokens = lambda: [core.headers['Authorization'] for core in preview.cores(self.config)]
        with mock.patch.object(preview, 'control', side_effect=lambda *_: answer) as control, mock.patch.object(preview, 'QUIET_SECONDS', .2), \
                mock.patch.object(preview.random, 'uniform', return_value=.01):
            self.assertEqual(tokens(), ['Bearer before'])
            threading.Thread(target=preview.listen, args=(folder,), daemon=True).start()
            time.sleep(.1)
            self.assertFalse(preview.AWAKE['live'])  # Remote access is off: no `relay` file, no connection.
            (folder / 'relay').touch()
            line, _ = relay.accept()
            self.assertIn(b'Authorization: Basic ', line.recv(4096))
            line.sendall(b'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n')
            self.until(lambda: (folder / 'woke').exists())
            tokens(); asked = control.call_count
            preview.AWAKE['at'] -= 120  # Two quiet minutes: the line is up, so no check is due.
            tokens(); self.assertEqual(control.call_count, asked)
            self.assertEqual(line.recv(64), preview.HEARTBEAT); line.sendall(b'\x81\x0abbt:hb-ack\x89\0')  # Its answer, and a ping: no news.
            time.sleep(.1); tokens(); self.assertEqual(control.call_count, asked)
            answer['sandboxes'][0]['token'] = 'after'  # The sandbox restarted with a new token.
            line.sendall(b'\x81\x05check')
            self.until(lambda: tokens() == ['Bearer after'])
            (folder / 'relay').unlink()
            self.until(lambda: not preview.AWAKE['live'])  # No answer to the next heartbeat, or Remote access off.
            asked = control.call_count
            preview.AWAKE['at'] -= 120
            tokens(); self.assertEqual(control.call_count, asked + 1)

    def test_the_computer_is_back_after_a_minute_awake_however_rare_checks_are(self):
        backs, clock = [], [1_000_000.0]
        def control(url, body, *_):
            if body['action'] == 'back':
                backs.append(clock[0])
                if len(backs) == 1:
                    raise OSError('The website is down')
            return {'sandboxes': [], 'recheck_ms': 1_800_000}
        def passes(seconds):
            for _ in range(seconds // 10):
                clock[0] += 10; preview.cores(self.config)
        with mock.patch.object(preview, 'control', side_effect=control), mock.patch.object(preview.time, 'time', side_effect=lambda: clock[0]):
            passes(50); self.assertEqual(backs, [])
            passes(60); self.assertEqual(len(backs), 1)
            passes(60); self.assertEqual(len(backs), 2)  # Tried again once, not at every pass.
            clock[0] += 8 * 3600  # Asleep overnight, but for a few seconds.
            passes(20); clock[0] += 600
            passes(50); self.assertEqual(len(backs), 2)
            passes(60); self.assertEqual(len(backs), 3)


class UpstreamTimeoutTests(unittest.TestCase):
    @unittest.skipIf(sys.platform == 'win32', 'Unix sockets')
    def test_connect_to_a_full_socket_times_out(self):
        # The timeout must apply to connect() itself, or a stuck tunnel blocks a browser request forever.
        with tempfile.TemporaryDirectory(prefix='cr-preview-', dir='/tmp') as folder:
            path = Path(folder) / 'full.sock'
            listener = socket.socket(socket.AF_UNIX)
            listener.bind(str(path)); listener.listen(0)
            waiting = []
            try:
                while True:
                    client = socket.socket(socket.AF_UNIX); client.setblocking(False); waiting.append(client)
                    client.connect(str(path))
            except BlockingIOError:
                pass
            upstream = preview.Upstream(path)
            upstream.timeout = .3
            failures = []
            def connect():
                try:
                    upstream.connect()
                except OSError as error:
                    failures.append(error)
            attempt = threading.Thread(target=connect, daemon=True)
            attempt.start(); attempt.join(3)
            self.assertFalse(attempt.is_alive(), 'connect() ignored the timeout')
            self.assertEqual(len(failures), 1)
            for client in [*waiting, listener]:
                client.close()

    @unittest.skipIf(sys.platform == 'win32', 'Unix sockets')
    def test_relay_keeps_accepting_after_a_failed_accept(self):
        # #902: one failed accept() ended the relay, so the preview stayed unavailable until it was reopened.
        for error in (ConnectionAbortedError(53, 'client left first'), OSError(24, 'Too many open files')):
            with self.subTest(error=error), tempfile.TemporaryDirectory(prefix='cr-preview-', dir='/tmp') as folder:
                path, real, served = Path(folder) / 'relay.sock', socket.socket.accept, threading.Event()
                fail = iter([error])
                def accept(sock):
                    if failure := next(fail, None):
                        raise failure
                    return real(sock)
                with mock.patch.object(socket.socket, 'accept', accept), \
                        mock.patch.object(preview.Relay, 'pipe', lambda self, client: (client.close(), served.set())):
                    relay = preview.Relay(None, 3000, 'device', path)
                    with socket.socket(socket.AF_UNIX) as client:
                        client.connect(str(path))
                        self.assertTrue(served.wait(3), 'the relay stopped accepting')
                    relay.terminate()

    def test_tunnel_refused_before_core_is_not_blamed_on_the_app(self):
        # #1798: the relay in front of a user's VPS answers the upgrade with 400, then a plain 200, so the report must
        # say "Tunnel unavailable", not "Cloud HTTP server unavailable". Core's own 409 still means the app is down.
        # #2016: no answer, or a 101 with no app answer back yet (a stalled sandbox), is the tunnel's too.
        # #3896: each says where it stopped. A 400 tries a real WebSocket handshake (`frames`) before cloudroom-tunnel.
        rows = [({'websocket': 400, 'frames': 400, 'cloudroom-tunnel': 200}, True, False, 'the tunnel request got HTTP 200'),
                ({'websocket': 409}, False, True, 'the tunnel request got HTTP 409'),
                ({'websocket': None}, True, False, 'the tunnel request failed before any answer'),
                ({'websocket': 101}, True, False, 'the tunnel opened, but nothing came back within 10 s')]
        for answers, refused, down, failure in rows:
            with self.subTest(answers=answers), socket.create_server(('127.0.0.1', 0)) as listener, \
                    tempfile.TemporaryDirectory(prefix='cr-preview-') as folder:
                def answer():
                    for _ in answers:
                        client, _ = listener.accept()
                        with client:
                            head = client.recv(4096).decode()
                            code = answers['frames' if 'Sec-WebSocket-Key' in head else head.split('Upgrade: ', 1)[1].split('\r\n', 1)[0]]
                            if code:
                                client.sendall(f'HTTP/1.1 {code} X\r\nContent-Length: 0\r\n\r\n'.encode())
                threading.Thread(target=answer, daemon=True).start()
                core = SimpleNamespace(url=f'http://127.0.0.1:{listener.getsockname()[1]}', headers={})
                relay, attempt = preview.Relay(core, 3000, 'device', Path(folder) / 'relay.sock'), preview.Attempt()
                try:
                    if 101 in answers.values():
                        relay.open(attempt)[0].close()
                    else:
                        self.assertRaises(OSError, relay.open, attempt)
                    self.assertEqual((not attempt.answered, relay.down, attempt.stage), (refused, down, failure))
                finally:
                    relay.terminate()
        # Only the probe's own tunnel counts: a browser's kept tunnel that ends while the probe's handshake waits doesn't
        # change what status says. The probe goes around the relay's listener, so a stopped listener or a missing socket
        # file is never ready, and a relay whose socket can't bind leaves nothing behind.
        real = socket.create_connection
        with socket.create_server(('127.0.0.1', 0)) as listener, tempfile.TemporaryDirectory(prefix='cr-preview-', dir=None if preview.WINDOWS else '/tmp') as folder, \
                mock.patch.object(socket, 'create_connection', lambda address, timeout=10, *rest: real(address, .5 if address == listener.getsockname() else timeout, *rest)):
            def core():
                browser, _ = listener.accept()
                browser.recv(4096); browser.sendall(b'HTTP/1.1 101 X\r\n\r\n')
                browser.recv(4096); browser.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
                probe, _ = listener.accept()
                with probe:
                    probe.recv(4096); browser.close()  # The probe's handshake gets no answer; the kept tunnel ends.
                    probe.recv(1)
                with contextlib.suppress(OSError):
                    for _ in tunnel.servers:  # The ready probe, on each loopback, gets the app's answer.
                        client, _ = listener.accept()
                        with client:
                            client.recv(4096); client.sendall(b'HTTP/1.1 101 X\r\n\r\n')
                            client.recv(4096); client.sendall(b'HTTP/1.1 405 X\r\nContent-Length: 0\r\n\r\n')
            threading.Thread(target=core, daemon=True).start()
            core = SimpleNamespace(url=f'http://127.0.0.1:{listener.getsockname()[1]}', headers={}, sandbox=False)
            tunnel = preview.Tunnel(Path(folder), core, 3000, 'gen', 'd' * 32, {'tunnel': True, 'reuse': True}, False, 0)
            try:
                with contextlib.closing(http.client.HTTPConnection('127.0.0.1', tunnel.server.server_port, timeout=5)) as browser:
                    browser.request('GET', '/', headers={'Host': tunnel.server.authority})
                    self.assertEqual(browser.getresponse().read(), b'ok')
                    self.assertEqual(tunnel.healthy(), (False, 'the tunnel request got no answer within 10 s'))
                self.assertEqual(tunnel.healthy(), (True, None))
                if not preview.WINDOWS:  # Windows has no Unix socket: every connection comes through client().
                    tunnel.socket_path.rename(tunnel.socket_path.with_suffix('.gone'))
                    self.assertEqual(tunnel.healthy(), (False, ''))
                    tunnel.socket_path.with_suffix('.gone').rename(tunnel.socket_path)
                    tunnel.process.listener.close()
                    self.assertEqual(tunnel.healthy(), (False, ''))
                    self.assertRaises(OSError, preview.Relay, None, 3000, 'device', Path(folder) / ('x' * 120))
                    self.assertNotIn(Path(folder) / ('x' * 120), preview.RELAYS)
            finally:
                tunnel.close()

    def test_a_relay_that_carries_only_websocket_messages_gets_frames(self):
        # #1798, #3896: the relay in front of a user's VPS refuses the raw upgrade. A real handshake then carries the same
        # bytes in frames, and the next connection starts with one. Core's close with 4409: nothing listens on the port.
        with socket.create_server(('127.0.0.1', 0)) as listener, tempfile.TemporaryDirectory(prefix='cr-preview-') as folder:
            seen = []
            def core():
                for answer in ('refuse', 'pong', 'down'):
                    client, _ = listener.accept()
                    with client:
                        read = lambda size: bytes(client.recv(1)[0] for _ in range(size))
                        head = b''
                        while b'\r\n\r\n' not in head: head += client.recv(1)
                        key = next((line[19:] for line in head.decode().split('\r\n') if line.startswith('Sec-WebSocket-Key: ')), None)
                        seen.append(key is not None)
                        if answer == 'refuse':
                            client.sendall(b'HTTP/1.1 400 X\r\nContent-Length: 0\r\n\r\n'); continue
                        accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
                        client.sendall(f'HTTP/1.1 101 X\r\nSec-WebSocket-Accept: {accept}\r\n\r\n'.encode())
                        if answer == 'down':
                            client.sendall(b'\x88\x02' + (4409).to_bytes(2, 'big')); continue
                        first, second = read(2); mask = read(4)
                        seen.append((first, bytes(b ^ mask[i % 4] for i, b in enumerate(read(second & 127)))))
                        client.sendall(b'\x82\x04pong')
            threading.Thread(target=core, daemon=True).start()
            relay = preview.Relay(SimpleNamespace(url=f'http://127.0.0.1:{listener.getsockname()[1]}', headers={}), 3000, 'device', Path(folder) / 'relay.sock')
            try:
                with relay.client() as local:
                    local.sendall(b'ping'); self.assertEqual(local.recv(4), b'pong')
                with relay.client() as local:
                    self.assertEqual(local.recv(4), b'')
                self.assertEqual(seen, [False, True, (0x82, b'ping'), True])
                self.assertEqual((relay.down, relay.names[0]), (True, 'frames'))
            finally:
                relay.terminate()


class WindowsPathTests(unittest.TestCase):
    """#958: Windows jobs run in Git Bash, so paths cross between its /c/... form and Python's C:/... form."""
    def test_paths_convert_both_ways_only_on_windows(self):
        with mock.patch.object(preview, 'WINDOWS', True):
            self.assertEqual(preview.native('/c/Users/Me Q/x'), 'C:/Users/Me Q/x')  # pathlib would read C:\c\Users.
            self.assertEqual(preview.native('/d'), 'D:/')
            self.assertEqual(preview.native(r'C:\Users\me\x'), 'C:/Users/me/x')
            for kept in ('~/Desktop', 'Desktop/x', '/tmp/x', '/é/x', 'C:/Users/me', '~'):
                self.assertEqual(preview.native(kept), kept)
            # Git Bash's tar reads a C: in an archive's path as a remote host, so shell commands get /c/...
            self.assertEqual(preview.posix(r'C:\Users\Me Q\x'), '/c/Users/Me Q/x')
            self.assertEqual(preview.posix(Path('D:/x')), '/d/x')
            self.assertEqual(preview.posix('/c/x'), '/c/x')
            self.assertEqual(preview.posix('C:rel'), 'C:rel')
            self.assertEqual(preview.posix(preview.native('/c/a b/c')), '/c/a b/c')
        with mock.patch.object(preview, 'WINDOWS', False):
            for path in ('/c/x', r'a\b', 'C:/x'):
                self.assertEqual((preview.native(path), preview.posix(path)), (path, path))

    def test_push_to_tmp_uses_git_bashs_tmp(self):
        """#2667: a push to /tmp goes where Git Bash, so `mac run`, reads it. Anything else, or no clean answer, as before.
        At Full, Git Bash resolves the whole path. Below Full it only says where /tmp is: its cygpath follows Cygwin's link
        files, which read-only commands can make, so an agent's path never reaches it, and `.` and `..` count by name."""
        cygpath = lambda out, code=0: mock.patch.object(preview.subprocess, 'run', return_value=SimpleNamespace(stdout=out.encode(), returncode=code))
        temp = 'C:/Users/Zoë/AppData/Local/Temp'
        with mock.patch.object(preview, 'WINDOWS', True), mock.patch.object(preview, 'git_bash', return_value='bash.exe'):
            for to, out, code, place in (('/tmp/a.txt', 'C:/Users/Zoë/AppData/Local/Temp/a.txt\n', 0, 'C:/Users/Zoë/AppData/Local/Temp/a.txt'),
                                         ('/tmp/../reports/', 'C:/Program Files/Git/reports\n', 0, 'C:/Program Files/Git/reports/'),
                                         ('/tmp/x', '//server/share/Temp/x\n', 0, '//server/share/Temp/x'), ('/tmp/x', '//?/C:/long/x\n', 0, 'C:/long/x'),
                                         ('/tmp/x', '//?/UNC/server/share/x\n', 0, '//server/share/x'), ('/tmp/x', 'C:/other/x\n', 1, None),
                                         ('/tmp/x', 'C:/a\nC:/b\n', 0, None), ('/tmp/a:b', 'C:/T/a\uf03ab\n', 0, None),
                                         ('/tmp/a\nb', 'C:/T/a\uf00ab\n', 0, None), ('/tmp/x', '/tmp/x\n', 0, None), ('/tmp/x', '', 0, None)):
                with cygpath(out, code) as run:  # Full: as before.
                    self.assertEqual(preview.bash_tmp(to, full=True), place, (to, out))
                self.assertEqual(run.call_args.kwargs['env']['CLOUDROOM_COMMAND'], to)
            for to, out, code, place in (('/tmp/a.txt', temp, 0, temp + '/a.txt'), ('/tmp', temp, 0, temp), ('/tmp/', temp, 0, temp + '/'),
                                         ('/tmp//./x/../y/.', temp, 0, temp + '/y'), ('/tmp/../tmp/cloudroom-tmp.1/link/x', temp, 0, temp + '/cloudroom-tmp.1/link/x'),
                                         ('/tmp/../reports/', temp, 0, None), ('/tmp/..', temp, 0, None), ('/tmp/a\\..\\..\\x', temp, 0, None),
                                         ('/tmp/x', '//server/share/Temp', 0, '//server/share/Temp/x'), ('/tmp/x', '//?/C:/long', 0, 'C:/long/x'),
                                         ('/tmp/x', '//?/UNC/server/share', 0, '//server/share/x'), ('/tmp/x', 'C:/other', 1, None),
                                         ('/tmp/x', 'C:/a\nC:/b', 0, None), ('/tmp/x', 'C:/T\uf03ab', 0, None), ('/tmp/x', '/tmp', 0, None), ('/tmp/x', '', 0, None)):
                with cygpath(out + '\n', code) as run:  # Below Full: Git Bash says only where /tmp is.
                    self.assertEqual(preview.bash_tmp(to), place, (to, out))
                for call in run.call_args_list:
                    self.assertEqual((call.args[0][2], call.kwargs['env']['CLOUDROOM_COMMAND']), ('/usr/bin/cygpath -m -- "$CLOUDROOM_COMMAND"', '/tmp'))
            with cygpath('C:/x\n') as run:
                for kept in (r'\tmp\x', '/tmpx', 'C:/tmp/a', '~/tmp'):
                    self.assertIsNone(preview.bash_tmp(kept), kept)
                self.assertEqual(preview.bash_tmp('/tmp/a/../b', 'D:/T'), 'D:/T/b')  # Git Bash's answer from before.
                run.assert_not_called()
            with mock.patch.object(preview, 'git_bash', return_value=None):  # A place the push would refuse: as before.
                before = preview.copy_command({'name': 'a.txt', 'to': '/tmp/a.txt'})[1]
            with cygpath('C:/T?\n'):
                self.assertEqual(preview.copy_command({'name': 'a.txt', 'to': '/tmp/a.txt'})[1], before)
        with mock.patch.object(preview, 'WINDOWS', False):
            self.assertIsNone(preview.bash_tmp('/tmp/a.txt'))  # Mac and Linux keep /tmp.

    def test_push_refuses_names_windows_cannot_store(self):
        for bad in ('', 'a:b', r'a\b', 'x?', 'a*b', '"q"', 'NUL', 'con.txt', 'CONIN$', 'CONOUT$.txt', 'COM1', 'COM¹', 'lpt9.log', 'LPT³', 'name.', 'name ', 'tab\there'):
            self.assertFalse(preview.windows_name(bad), bad)
        for good in ('notes.txt', 'ü q.txt', 'CONSOLE', 'nul2', '.env', 'COM10'):
            self.assertTrue(preview.windows_name(good), good)
        with mock.patch.object(preview, 'WINDOWS', True):
            for bad_to in ('C:', 'C:rel'):
                with self.assertRaises(ValueError):
                    preview.copy_command({'name': 'a.txt', 'to': bad_to})

    @unittest.skipUnless(sys.platform.startswith('linux'), 'Runs the Windows push with GNU tar and Bash')
    def test_windows_push_accepts_escaped_emoji_but_rejects_forbidden_names(self):
        # Make GNU tar escape the emoji as octal bytes, as Git Bash does even in UTF-8 (#5559).
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(preview, 'WINDOWS', True), \
                mock.patch.object(preview, 'COPY_TAR', 'env LC_ALL=C tar'):
            target = Path(folder) / 'out'
            command, *_ = preview.copy_command({'name': 'icons', 'to': str(target)}, tmp=False)
            def push(name):
                data = io.BytesIO()
                with tarfile.open(fileobj=data, mode='w:gz') as archive:
                    archive.addfile(tarfile.TarInfo('icons/' + name))
                return subprocess.run(['bash', '-c', command], input=data.getvalue(), capture_output=True, check=False)
            for bad in ('a\nb', 'COM¹.txt', r'\360\237\221\221.txt'):
                self.assertIn(b'names Windows cannot store', push(bad).stderr)
            copied = push('👑.txt')
            self.assertEqual(copied.returncode, 0, copied.stderr)
            self.assertTrue((target / '👑.txt').is_file())

    @unittest.skipUnless(sys.platform.startswith('linux'), 'Runs the Windows push with GNU find and Bash')
    def test_windows_push_with_a_large_environment(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(preview, 'WINDOWS', True):
            source = Path(folder, 'file.txt')
            source.write_bytes(b'a' * 45_000)
            data = subprocess.check_output(['tar', '-czf', '-', '-C', folder, source.name])
            target = Path(folder, 'out.txt')
            command, *_ = preview.copy_command({'name': source.name, 'to': str(target)}, tmp=False)
            # Lower ARG_MAX to 128 KiB so the inherited environment leaves less than find's 2 KiB reserve.
            def push():
                return subprocess.run(['bash', '-c', 'ulimit -s 512; ' + command], input=data, capture_output=True, check=False,
                                      env={'PATH': '/usr/bin', 'EXTRA': 'x' * 129_100})
            copied = push()
            self.assertEqual(copied.returncode, 0, copied.stderr)
            self.assertEqual(target.read_bytes(), source.read_bytes())
            target.write_bytes(b'keep')
            self.assertIn(b'already exists', push().stderr)
            self.assertEqual(target.read_bytes(), b'keep')

    def test_windows_helper_runs_at_normal_priority_without_elevation(self):
        task = ElementTree.fromstring(preview.windows_task_xml(Path('preview')))
        self.assertEqual(task.findtext('{*}Settings/{*}Priority', '7'), '5')
        self.assertEqual(task.findtext('{*}Principals/{*}Principal/{*}RunLevel'), 'LeastPrivilege')

    def test_windows_preview_tools_run_without_a_console(self):
        with tempfile.TemporaryDirectory() as root, mock.patch.object(preview, 'WINDOWS', True), \
                mock.patch.object(preview, 'NO_WINDOW', 0x08000000), mock.patch.object(subprocess, 'run') as run:
            folder = Path(root)
            def keygen(*args, **kwargs):
                (folder / 'id_ed25519').touch()
                (folder / 'id_ed25519.pub').write_text('ssh-ed25519 test')
            run.side_effect = keygen
            self.assertEqual(preview.identity(folder), 'ssh-ed25519 test')
            self.assertEqual(preview.identity(folder), 'ssh-ed25519 test')
            run.assert_called_once()
            self.assertEqual(run.call_args.kwargs.get('creationflags', 0), preview.NO_WINDOW)

            run.side_effect = None
            run.return_value.stdout = b'issuer=test'
            with mock.patch.object(socket, 'create_connection'), mock.patch.object(preview.ssl, 'create_default_context'), \
                    mock.patch.dict(preview.ISSUERS, clear=True):
                self.assertEqual(preview.issuer('https://localhost'), 'direct issuer=test')
            self.assertEqual(run.call_args.kwargs.get('creationflags', 0), preview.NO_WINDOW)

    def test_windows_job_env_strips_server_vars(self):
        env = preview.windows_job_env('echo hi', {
            'PATH': r'C:\Windows\System32',
            'USERPROFILE': r'C:\Users\me',
            'NODE_ENV': 'production',
            'ELECTRON_RUN_AS_NODE': '1',
            'ROOM_CLI': r'C:\app\room-cli',
            'ROOM_DATA_DIR': r'C:\data',
            'BB_SERVER_PORT': '4000',
            'BB_SERVER_HEADERS': '{"authorization":"secret"}',
            'CLOUDROOM_SERVER_URL': 'http://127.0.0.1:4000',
            'CLOUDROOM_ROOM_CLI': r'C:\app',
            'CLOUDROOM_PREVIEW_START': 'abc',
        })
        self.assertEqual(env['PATH'], r'C:\Windows\System32')
        self.assertEqual(env['USERPROFILE'], r'C:\Users\me')
        self.assertEqual(env['MSYSTEM'], 'MINGW64')
        self.assertEqual(env['CHERE_INVOKING'], '1')
        self.assertEqual(env['CLOUDROOM_COMMAND'], 'echo hi')
        self.assertEqual(env['ROOM_PYTHON'], sys.executable)
        for stripped in ('NODE_ENV', 'ELECTRON_RUN_AS_NODE', 'ROOM_CLI', 'ROOM_DATA_DIR',
                         'BB_SERVER_PORT', 'BB_SERVER_HEADERS', 'CLOUDROOM_SERVER_URL',
                         'CLOUDROOM_ROOM_CLI', 'CLOUDROOM_PREVIEW_START'):
            self.assertNotIn(stripped, env)
        # The Scheduled Task's pythonw.exe hands jobs its console python.exe, so browser-harness output reaches them (#4241).
        with tempfile.TemporaryDirectory() as folder:
            for name in ('pythonw.exe', 'python.exe'):
                Path(folder, name).touch()
            with mock.patch.object(preview.sys, 'executable', str(Path(folder, 'pythonw.exe'))):
                self.assertEqual(preview.windows_job_env('echo hi', {})['ROOM_PYTHON'], str(Path(folder, 'python.exe')))

    def test_read_only_hides_every_private_data_path(self):
        """Security fix: Windows Read-only and Ask first label NO_READ_UP each path privateDataPaths() hides from sandboxed
        agents (macOS hides the whole data folder), so a cloud agent can't read added Claude logins or plugin keys. Tools stay readable."""
        private = ['auth.json', 'config.json', 'env.json', 'machine-environment-key', 'desktop-browser-broker.json', 'thread-shares.json',
                   'bb.db', 'search.db-wal', 'cloudroom.db-journal', 'history/t.jsonl', 'cache/cloud/t.json', 'search/index',
                   'chat-file-copies/a.png', 'worktree-notes/env-1/.env', 'plugins/accounts/secrets/s', 'plugins/accounts/antigravity/oauth.json',
                   'plugins/accounts/antigravity-local-backup.json', 'plugins/accounts/antigravity-mac-cloud-1/token',
                   'plugins/accounts/profiles/p1/.credentials.json', 'plugins/snapshots/s.json', 'plugins/github/secrets/.http-token',
                   'plugins/provider-cloudroom-agent/bridge-data/pi-home/token', 'cloudroom-preview/config.json', 'cloudroom-preview-old/id_ed25519',
                   'plugins/automations/data.db', 'plugins/automations/data.db-wal',  # A plugin's database: loops' API keys.
                   'desktop/Network/Cookies']  # A Dev build's desktop profile (run-electron-dev.mjs).
        with tempfile.TemporaryDirectory() as home:
            data = Path(home).resolve() / 'data'
            shared = ['bin/room-cli', 'browser-harness/python.exe', 'worktrees/w/a.txt', 'attachments/p/a.png', 'AGENTS.md',
                      'plugins/automations/logs/plugin.log', 'plugins/environment-git-worktree/host-data/worktrees/w/a.txt',
                      'plugins/accounts/profiles/p1/settings.json']  # On Windows a hard link to the user's own ~/.claude file.
            for name in (*private, *shared):
                (data / name).parent.mkdir(parents=True, exist_ok=True)
                (data / name).write_text('x')
            labels = {}
            with mock.patch.object(preview.Path, 'home', return_value=Path(home)), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                    mock.patch.object(preview, 'windows_set_integrity', side_effect=lambda path, sddl, propagate=True: labels.setdefault(Path(path), (sddl, propagate))):
                preview.windows_protect_data(data)
            # Hidden now: by its own label, or a folder label that reached all the folder held (propagate).
            hidden = lambda path: any('NR' in labels.get(p, ('', 0))[0] and (p == path or labels[p][1]) for p in (path, *path.parents))
            self.assertEqual([name for name in private if not hidden(data / name)], [])
            self.assertEqual([name for name in shared if hidden(data / name) or any(data / name in (p, *p.parents) for p in labels)], [])
            # The app saves a token by renaming a temp file over it, and a renamed file keeps its own label: so the folders
            # that hold private files themselves get a label for what is made in them later, and nothing else.
            accounts = data / 'plugins/accounts'
            self.assertEqual({path: label for path, label in labels.items() if 'IO' in label[0]},
                             {**{path: (preview.WINDOWS_NEW_FILES_HIDDEN, False) for path in (data, data / 'plugins/automations')},
                              **{path: (preview.WINDOWS_NEW_ITEMS_HIDDEN, False) for path in
                                 (accounts, accounts / 'profiles', accounts / 'profiles/p1')}})
            # A folder that holds secrets is made first, so what is made in it while a command runs inherits its label.
            fresh = Path(home).resolve() / 'fresh'
            fresh.mkdir()
            with mock.patch.object(preview.Path, 'home', return_value=Path(home)), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                    mock.patch.object(preview, 'windows_set_integrity', side_effect=lambda path, sddl, propagate=True: labels.setdefault(Path(path), (sddl, propagate))):
                preview.windows_protect_data(fresh)
            self.assertEqual([name for name in (*preview.WINDOWS_PROTECTED_FOLDERS, 'plugins/accounts/profiles') if (fresh / name) not in labels], [])
            self.assertIn(fresh / 'plugins/provider-uncensored/bridge-data/pi-home', labels)  # Before Pi's first turn writes its token.
            # A private path that can't be labeled stops the command; one that is gone, or another Mac's install, does not.
            (Path(home) / '.cloudroom-machines').mkdir()
            def fail(error, name='auth.json'):
                def label(path, sddl, propagate=True):
                    if Path(path).name == name:
                        raise error
                with mock.patch.object(preview.Path, 'home', return_value=Path(home)), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                        mock.patch.object(preview, 'windows_set_integrity', side_effect=label):
                    preview.windows_protect_data(data)
            with self.assertRaisesRegex(PermissionError, "couldn't hide auth.json"):
                fail(PermissionError(5, 'Access is denied'))
            with self.assertRaisesRegex(PermissionError, "couldn't hide accounts"):
                fail(PermissionError(5, 'Access is denied'), 'accounts')
            fail(FileNotFoundError(2, 'gone'))
            fail(PermissionError(5, 'Access is denied'), '.cloudroom-machines')
            (Path(home) / '.ssh').mkdir()  # Security fix: the user's own keys are hidden too, and stop the command as well.
            with self.assertRaisesRegex(PermissionError, "couldn't hide .ssh"):
                fail(PermissionError(5, 'Access is denied'), '.ssh')
            # Security fix: the Windows desktop profile (%APPDATA%\Cloudroom) holds plain-text cookies and a copy of the relay
            # key. It is hidden too, and one that can't be labeled stops the command.
            appdata = Path(home).resolve() / 'AppData' / 'Roaming'
            (appdata / 'Cloudroom' / 'Network').mkdir(parents=True)
            with mock.patch.object(preview, 'WINDOWS', True), mock.patch.dict(os.environ, {'APPDATA': str(appdata)}):
                with mock.patch.object(preview.Path, 'home', return_value=Path(home)), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                        mock.patch.object(preview, 'windows_set_integrity', side_effect=lambda path, sddl, propagate=True: labels.__setitem__(Path(path), (sddl, propagate))):
                    preview.windows_protect_data(data)
                self.assertEqual(labels[appdata / 'Cloudroom'], (preview.WINDOWS_HIDDEN, True))
                with self.assertRaisesRegex(PermissionError, "couldn't hide Cloudroom"):
                    fail(PermissionError(5, 'Access is denied'), 'Cloudroom')
            # Security fix: so is the `cloudroom` CLI's config folder with its Compute API key, %APPDATA%\cloudroom, the
            # stable channel's profile folder. With only another channel's app installed it is missing: it is made first, so
            # a login while a command runs saves the key with the label.
            nightly = Path(home).resolve() / 'Nightly' / 'Roaming'
            nightly.mkdir(parents=True)
            with mock.patch.object(preview, 'WINDOWS', True), mock.patch.dict(os.environ, {'APPDATA': str(nightly)}):
                with mock.patch.object(preview.Path, 'home', return_value=Path(home)), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                        mock.patch.object(preview, 'windows_set_integrity', side_effect=lambda path, sddl, propagate=True: labels.__setitem__(Path(path), (sddl, propagate))):
                    preview.windows_protect_data(data)
                self.assertEqual(labels[nightly / 'cloudroom'], (preview.WINDOWS_HIDDEN, True))
                with self.assertRaisesRegex(PermissionError, "couldn't hide the cloudroom CLI's folder "):
                    fail(PermissionError(5, 'Access is denied'), 'cloudroom')
            # A plugin snapshot restore deletes a plugin's secrets and copies them back while the helper runs: a new folder.
            secrets, calls = data / 'plugins/github/secrets', []
            with mock.patch.object(preview.Path, 'home', return_value=Path(home)), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                    mock.patch.object(preview, 'windows_set_integrity', side_effect=lambda path, sddl, propagate=True: calls.append(Path(path))):
                preview.windows_protect_data(data)
                calls.clear()
                preview.windows_protect_data(data)
                self.assertNotIn(secrets, calls)  # A folder is labeled once per run.
                secrets.rename(secrets.with_name('secrets-old'))  # Kept, so the new folder can't reuse its inode.
                secrets.mkdir()
                preview.windows_protect_data(data)
                self.assertIn(secrets, calls)

    def test_read_only_hides_pi_bridge_sessions(self):
        """Security fix (#4488): Windows Read-only and Ask first hide pi-bridge-sessions (Cloudroom Agent, Uncensored,
        and Pi transcripts) in each existing data folder, pre-create it before transcripts are written, fail closed if
        it can't be labeled, and label legacy ~/.bb/pi-bridge-sessions best-effort when it exists."""
        with tempfile.TemporaryDirectory() as home:
            home = Path(home).resolve()
            data = home / '.gui-cloudroom-dev'
            default_data = home / '.gui-cloudroom'
            legacy_sessions = home / '.bb' / 'pi-bridge-sessions'
            transcript = default_data / 'pi-bridge-sessions' / 'thr_private_uncensored.jsonl'
            legacy_transcript = legacy_sessions / 'thr_legacy.jsonl'
            data.mkdir(parents=True)
            for file in (transcript, legacy_transcript):
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('{"secret":"transcript"}\n')
            labels = {}
            with mock.patch.object(preview.Path, 'home', return_value=home), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                    mock.patch.object(preview, 'windows_set_integrity', side_effect=lambda path, sddl, propagate=True: labels.setdefault(Path(path), (sddl, propagate))):
                preview.windows_protect_data(data)
            hidden = lambda path: any('NR' in labels.get(p, ('', 0))[0] and (p == path or labels[p][1]) for p in (path, *path.parents))
            self.assertTrue((data / 'pi-bridge-sessions').is_dir())
            self.assertEqual(labels.get(data / 'pi-bridge-sessions'), (preview.WINDOWS_HIDDEN, True))
            self.assertTrue(hidden(transcript))
            self.assertTrue(hidden(legacy_transcript))
            self.assertEqual(labels.get(legacy_sessions), (preview.WINDOWS_HIDDEN, True))
            # A data folder's pi-bridge-sessions that can't be labeled stops the command; legacy ~/.bb is best-effort.
            def fail_on(target):
                def label(path, sddl, propagate=True):
                    if Path(path) == target:
                        raise PermissionError(5, 'Access is denied')
                with mock.patch.object(preview.Path, 'home', return_value=home), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                        mock.patch.object(preview, 'windows_set_integrity', side_effect=label):
                    preview.windows_protect_data(data)
            with self.assertRaisesRegex(PermissionError, "couldn't hide pi-bridge-sessions"):
                fail_on(default_data / 'pi-bridge-sessions')
            fail_on(legacy_sessions)
            # Missing legacy ~/.bb/pi-bridge-sessions is skipped without creating it.
            shutil.rmtree(home / '.bb')
            with mock.patch.object(preview.Path, 'home', return_value=home), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                    mock.patch.object(preview, 'windows_set_integrity'):
                preview.windows_protect_data(data)
            self.assertFalse((home / '.bb').exists())
            # One that links to a data folder, or to a folder above it, hides neither: tools and worktrees stay readable.
            (home / '.bb').mkdir()
            for target in (home, default_data):
                legacy_sessions.symlink_to(target)
                labels = []
                with mock.patch.object(preview.Path, 'home', return_value=home), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                        mock.patch.object(preview, 'windows_set_integrity', side_effect=lambda path, sddl, propagate=True: labels.append((Path(path), sddl))):
                    preview.windows_protect_data(data)
                    self.assertNotIn(target, preview.hidden_folders(data)[1])
                self.assertNotIn((target, preview.WINDOWS_HIDDEN), labels)
                legacy_sessions.unlink()

    def test_read_only_hides_browser_harness_tokens(self):
        """Security fix: on Windows, browser-harness's daemon takes requests on loopback with the token in its
        bu-<name>.port file, and with it drives the browser the user allowed. Read-only and Ask first hide its runtime
        folder, made first so a port file written later inherits the label, and stop when they can't. Daemons from before
        stop there, and in the folder this computer's env vars gave browser-harness before the launcher pinned it."""
        with tempfile.TemporaryDirectory() as home:
            home, labels = Path(home), {}
            data, harness, old = home / 'data', home / '.config' / 'browser-harness', home / 'xdg' / 'browser-harness' / 'runtime'
            runtime = harness / 'runtime'
            for name in ('tmp/bu-default.log', 'agent-workspace/agent_helpers.py'):  # No tokens: they stay readable.
                (harness / name).parent.mkdir(parents=True)
                (harness / name).write_text('x')
            (data / 'browser-harness').mkdir(parents=True)
            old.mkdir(parents=True)
            env = {key: value for key, value in os.environ.items()
                   if key not in ('BH_RUNTIME_DIR', 'BH_TMP_DIR', 'BH_HOME', 'BROWSER_HARNESS_HOME')}

            def protect(home, label=lambda path, sddl, propagate=True: labels.__setitem__(Path(path), (sddl, propagate))):
                with mock.patch.object(preview.Path, 'home', return_value=home), mock.patch.object(preview, '_WIN_PROTECTED', set()), \
                        mock.patch.object(preview, 'windows_set_integrity', side_effect=label), \
                        mock.patch.dict(os.environ, {**env, 'XDG_CONFIG_HOME': str(home / 'xdg')}, clear=True):
                    preview.windows_protect_data(data)

            protect(home)
            self.assertTrue(runtime.is_dir())  # Made before any daemon writes in it.
            self.assertEqual(preview.browser_harness_runtime().relative_to(Path.home()), runtime.relative_to(home))
            self.assertEqual(labels[runtime], (preview.WINDOWS_HIDDEN, True))  # The folder, and all it holds or gets.
            self.assertEqual([path for path in labels if harness in path.parents and path != runtime], [])
            self.assertNotIn(data / 'browser-harness', labels)  # Cloudroom's install stays readable, as its other tools.
            # Both had their daemons stopped (browser_harness_rotate). The old one is the user's own folder: no label.
            self.assertEqual([(folder / preview.BROWSER_HARNESS_MARK).exists() for folder in (runtime, old)], [True, True])
            self.assertNotIn(old, labels)
            # A folder that can't be labeled or made stops the command: a daemon could make one later, unlabeled.
            def refuse(path, sddl, propagate=True):
                if Path(path) == runtime:
                    raise PermissionError(5, 'Access is denied')
            with self.assertRaisesRegex(PermissionError, "couldn't hide browser-harness's folder .*runtime"):
                protect(home, refuse)
            other = home / 'other'
            (other / '.config').mkdir(parents=True)
            (other / '.config' / 'browser-harness').write_text('x')  # Not a folder, so runtime can't be made.
            with self.assertRaisesRegex(PermissionError, "couldn't hide browser-harness's folder"):
                protect(other)

    def test_hiding_browser_harness_stops_its_daemons_from_before(self):
        """Security fix: a daemon started before its runtime folder was hidden wrote a token that a Read-only command
        may have kept. Each one there is stopped with that token, whatever browser it drives, once, and a remote
        browser's name stays its own. One that still takes its token, or doesn't answer in time, is asked again later."""
        def daemon(kind, stops=True, answers=True):
            """browser-harness's daemon on Windows: one JSON line in, one out, only with its token (daemon.py handler)."""
            server, asked = socket.create_server(('127.0.0.1', 0)), []

            def serve():
                with server:
                    while True:
                        conn, _ = server.accept()
                        with conn:
                            request = json.loads(conn.makefile().readline())
                            asked.append(request['meta'])
                            if not answers:
                                conn.recv(1)  # Until the helper gives up.
                                continue
                            reply = ({'error': 'unauthorized'} if request['token'] != 't' else {'ok': True}
                                     if request['meta'] == 'shutdown' else {'pong': True, 'browser_kind': kind})
                            conn.sendall((json.dumps(reply) + '\n').encode())
                        if reply.get('ok') and stops:
                            return
            threading.Thread(target=serve, daemon=True).start()
            return server.getsockname()[1], asked

        with tempfile.TemporaryDirectory() as runtime:
            runtime = Path(runtime)
            mark = runtime / preview.BROWSER_HARNESS_MARK
            with socket.create_server(('127.0.0.1', 0)) as closed:
                (runtime / 'bu-gone.port').write_text(json.dumps({'port': closed.getsockname()[1], 'token': 't'}))
            (runtime / 'bu-junk.port').write_text('not JSON')
            daemons = {kind: daemon(kind) for kind in ('local', 'cdp', 'cloud', 'other')}
            for kind, (port, _) in daemons.items():  # 'other' has the port now, with another token than the file's.
                (runtime / f'bu-{kind}.port').write_text(json.dumps({'port': port, 'token': 'old' if kind == 'other' else 't'}))
            for _ in range(2):  # Once: then the mark says no daemon from before is left.
                preview.browser_harness_rotate(runtime, timeout=0.5)
            self.assertEqual({kind: asked for kind, (_, asked) in daemons.items()},
                             {'local': ['ping', 'shutdown'], 'cdp': ['ping', 'shutdown'], 'cloud': ['ping', 'shutdown'], 'other': ['ping']})
            self.assertTrue(mark.exists())
            # As after browser-harness's own restart, a remote browser's name never falls back to the local browser.
            self.assertEqual({path.name: json.loads(path.read_text())['kind'] for path in runtime.glob('*.remote')},
                             {'bu-cdp.remote': 'cdp', 'bu-cloud.remote': 'cloud'})
            mark.unlink()
            for answers, stops in ((True, 2), (False, 0)):  # One that doesn't answer may not be browser-harness: no stop.
                port, asked = daemon('local', stops=False, answers=answers)
                (runtime / 'bu-local.port').write_text(json.dumps({'port': port, 'token': 't'}))
                for _ in range(2):
                    preview.browser_harness_rotate(runtime, timeout=0.5)
                self.assertFalse(mark.exists())
                self.assertEqual(asked.count('shutdown'), stops)

    def test_windows_self_check_reads_every_profile_and_needs_each_answer(self):
        """Security fix: the Windows self-check passed nothing to cmd.exe it could read (list2cmdline's \\"), read only the
        first desktop profile, and took a read that never ran as hidden. Each read must answer BLOCKED, and a profile made
        later gets its own check. It also reads a file renamed into browser-harness's runtime folder, as its daemon writes
        the port file with its token."""
        with tempfile.TemporaryDirectory() as home:
            home = Path(home).resolve()
            data, appdata = home / '.gui-cloudroom', home / 'AppData' / 'Roaming'
            states = [appdata / name / 'Local State' for name in preview.DESKTOP_APPS] + [data / 'desktop' / 'Local State']
            for state in states:
                state.parent.mkdir(parents=True)
                state.write_text('{}')
            (data / 'cloudroom-preview').mkdir()
            runtime = home / '.config' / 'browser-harness' / 'runtime'
            runtime.mkdir(parents=True)  # windows_protect_data makes it.
            seen = []

            def run(answer):
                def start(command, cwd=None, env=None, sandboxed=False):
                    self.assertTrue(sandboxed)
                    self.assertIn(' /d /s /c "%CLOUDROOM_CHECK%"', command)  # Short: a new sign-in session takes 1,024 characters.
                    seen.append(command := env['CLOUDROOM_CHECK'])
                    Path(command.split('echo ok>"')[1].split('"')[0]).write_text('ok')
                    # Only the probe, renamed over its final name: never a bu-*.port file browser-harness would list.
                    self.assertEqual([path.name for path in runtime.iterdir()], [command.split(f'type "{runtime}{os.sep}')[1].split('"')[0]])
                    self.assertTrue(next(runtime.iterdir()).name.startswith('containment-check-'))
                    for target in (part.split('"')[0] for part in command.split('echo BLOCKED>"')[1:]):
                        if answer(Path(target).name) is not None:
                            Path(target).write_text(answer(Path(target).name))
                    pipe = lambda: io.BytesIO(b'')
                    return SimpleNamespace(stdin=pipe(), stdout=pipe(), stderr=pipe(), wait=lambda: 0), None
                low = Path(tempfile.mkdtemp(dir=home))
                with mock.patch.object(preview, 'WINDOWS', True), mock.patch.dict(os.environ, {'APPDATA': str(appdata)}), \
                        mock.patch.object(preview.Path, 'home', return_value=home), \
                        mock.patch.object(preview, 'windows_protect_data'), mock.patch.object(preview, 'windows_stop'), \
                        mock.patch.object(preview, 'windows_private_temp', return_value=low), \
                        mock.patch.object(preview, 'windows_start', side_effect=start):
                    return preview.windows_containable(data / 'cloudroom-preview', data)

            self.assertTrue(run(lambda name: 'BLOCKED'))
            self.assertTrue(all(str(state) in seen[-1] for state in states))  # Every channel's profile and the Dev build's.
            self.assertFalse(run(lambda name: 'READ' if name == 'profile-1' else 'BLOCKED'))  # A profile a Low command can read.
            self.assertFalse(run(lambda name: None if name == 'profile-2' else 'BLOCKED'))  # A read that never answered.
            self.assertFalse(run(lambda name: 'READ' if name == 'browser' else 'BLOCKED'))  # A port file a Low command can read.
            self.assertEqual(list(runtime.iterdir()), [])  # The probe is gone.

            # The result is kept until the profiles change: a new one is checked first.
            jobs, profiles = preview.MacJobs(data / 'cloudroom-preview'), [states[:1]]
            with mock.patch.object(preview, 'WINDOWS', True), \
                    mock.patch.object(preview, 'windows_profile_states', side_effect=lambda data: tuple(profiles[0])), \
                    mock.patch.object(preview, 'windows_containable', return_value=True) as check:
                self.assertTrue(jobs.containable(data) and jobs.containable(data))
                self.assertEqual(check.call_count, 1)
                profiles[0] = states[:2]
                self.assertTrue(jobs.containable(data))
                self.assertEqual(check.call_count, 2)


@unittest.skipUnless(sys.platform == 'win32', 'Windows helper lifecycle')
class WindowsLifecycleTests(unittest.TestCase):
    def test_start_confirms_and_stop_asks_the_helper_to_exit(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            shutil.copyfile(spec.origin, folder / 'client.py')
            (folder / 'pid').write_text(str(os.getpid()))  # An old helper's pid file must never be used to stop anything.
            preview.windows(folder, False)
            self.assertTrue(preview.running(folder))
            self.assertTrue((folder / 'started').read_text())
            with self.assertRaises(OSError):  # A second start can't take the lock; it ends, and the running helper stays.
                preview.windows(folder, False)
            self.assertTrue(preview.running(folder))
            preview.windows(folder, True)
            self.assertFalse(preview.running(folder))
            preview.windows(folder, True)  # Stopping a stopped helper is a no-op.


@unittest.skipIf(sys.platform == 'win32', 'POSIX file modes')
class SetupTests(unittest.TestCase):
    def test_mac_setup_kickstarts_only_a_dormant_preview_helper(self):
        for dormant in (False, True):
            with self.subTest(dormant=dormant), tempfile.TemporaryDirectory() as root:
                folder, connection = Path(root) / 'preview', Path(root) / 'cloudroom.json'
                folder.mkdir()
                preview.save(connection, {})
                kicks = []
                def launchctl(args, **kwargs):
                    if args[1] == 'kickstart':
                        kicks.append(args)
                    if (args[1] == 'bootstrap' and not dormant) or args[1] == 'kickstart':
                        preview.exclusive(lock)
                    return subprocess.CompletedProcess(args, 1 if args[1] == 'print' else 0)
                with (folder / 'lock').open('a') as lock, mock.patch.object(sys, 'platform', 'darwin'), \
                        mock.patch.object(Path, 'home', return_value=Path(root)), mock.patch.object(preview, 'identity'), \
                        mock.patch.object(subprocess, 'run', side_effect=launchctl):
                    self.assertEqual(preview.configure(folder, connection, True, None), {'enabled': True})
                    kickstart = ['launchctl', 'kickstart', f'gui/{os.getuid()}/{preview.label(folder)}']
                    self.assertEqual(kicks, [kickstart] if dormant else [])

    def test_each_account_keeps_its_own_key_and_device(self):
        # #109: after an account switch on one Mac, setup refused forever, so Mac access never started again. Switching back
        # must return the first account's device: its sandboxes that slept through the switch refuse any other.
        with tempfile.TemporaryDirectory() as root:
            folder, connection = Path(root) / 'preview', Path(root) / 'cloudroom.json'
            def sign_in(account):
                connection.write_text(json.dumps({'account': {'id': account}, 'sandboxToken': 'token'})); connection.chmod(0o600)
                preview.configure(folder, connection, False, None, computer='a' * 64)
                config = preview.private_json(folder / 'config.json')
                self.assertEqual(config['computer'], hashlib.sha256((account + ':' + 'a' * 64).encode()).hexdigest())
                return config['device'], (folder / 'id_ed25519.pub').read_text()
            first, second = str(uuid.uuid4()), str(uuid.uuid4())
            a, b = sign_in(first), sign_in(second)
            self.assertNotEqual(a[0], b[0])
            self.assertNotEqual(a[1], b[1])
            self.assertEqual(sign_in(first), a)
            self.assertEqual(sign_in(second), b)

    def test_a_set_changed_or_cleared_extra_ca_restarts_the_helper(self):
        # #3118: without --restart, the running service kept the CA it started with, so a new private CA still failed TLS.
        with tempfile.TemporaryDirectory() as root:
            folder, connection, restarts = Path(root) / 'preview', Path(root) / 'cloudroom.json', []
            connection.write_text(json.dumps({'account': {'id': str(uuid.uuid4())}, 'sandboxToken': 'token'})); connection.chmod(0o600)
            with mock.patch.object(preview, 'launch', lambda folder, stop=False: stop or restarts.append(1)), \
                    mock.patch.object(preview, 'running', lambda folder: True), mock.patch.object(preview, 'identity', lambda folder: None), \
                    mock.patch.object(preview.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)):
                for ca in ['', '', '/a.pem', '/a.pem', '/b.pem', '']:
                    with mock.patch.dict(os.environ, {'NODE_EXTRA_CA_CERTS': ca}):
                        preview.configure(folder, connection, True, None)
            self.assertEqual(len(restarts), 4)  # First setup, set, changed, cleared; never for an unchanged one.

    def test_saved_paths_keep_no_appimage_folder_and_each_entry_once(self):
        # #5638: an AppImage launch saved its own and other AppImages' folders ahead of /usr/bin in the service's PATH and
        # shellPath. Once their app exits, anyone can make them again in /tmp, with a `git` in them.
        with tempfile.TemporaryDirectory() as root:
            folder, connection, starts = Path(root) / 'preview', Path(root) / 'cloudroom.json', []
            connection.write_text(json.dumps({'account': {'id': str(uuid.uuid4())}, 'sandboxToken': 'token'})); connection.chmod(0o600)
            unit, clean = Path(root) / 'systemd/user' / (preview.label(folder) + '.service'), 'Environment="PATH=/home/me/.local/bin:/usr/bin"\n'
            dirty = ('/home/me/.local/bin:/tmp/.mount_CloudrAbC123:/tmp/.mount_CloudrAbC123/usr/sbin:/home/me/.local/bin:'
                     '/tmp/.mount_OtherXyZ789/usr/bin:/tmp/appimage_extracted_0a1b/usr/bin:/opt/squashfs-root/bin:/usr/bin')
            with mock.patch.object(preview, 'launch', lambda folder, stop=False: (stop or starts.append(1), preview.systemd(folder, preview.label(folder), stop))), \
                    mock.patch.object(preview, 'running', lambda folder: True), mock.patch.object(preview, 'identity', lambda folder: None), \
                    mock.patch.object(preview.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)), \
                    mock.patch.dict(os.environ, {'XDG_CONFIG_HOME': root, 'APPDIR': '/opt/squashfs-root/', 'PATH': dirty, 'CLOUDROOM_SHELL_PATH': dirty}):
                preview.configure(folder, connection, True, None)
                self.assertIn(clean, unit.read_text())
                self.assertEqual(preview.private_json(folder / 'config.json')['shellPath'], '/home/me/.local/bin:/usr/bin')
                # An install that saved them heals, even when this launch's shell lookup fails.
                preview.save(folder / 'config.json', {**preview.private_json(folder / 'config.json'), 'shellPath': dirty})
                del os.environ['CLOUDROOM_SHELL_PATH']
                preview.configure(folder, connection, True, None)
                self.assertEqual(preview.private_json(folder / 'config.json')['shellPath'], '/home/me/.local/bin:/usr/bin')
                # So does one whose config.json is clean but whose service is not, as after a `configure --no-start`.
                unit.write_text(unit.read_text().replace(clean, f'Environment="PATH={dirty}"\n'))
                preview.configure(folder, connection, False, None)
                preview.configure(folder, connection, True, None)
                self.assertIn(clean, unit.read_text())
                preview.configure(folder, connection, True, None)  # A clean service doesn't restart.
            self.assertEqual(len(starts), 3)


class MacJobTests(unittest.TestCase):
    def test_job_core_gave_up_on_never_runs(self):
        # Feedback #247: a slow Mac ran a --write job after Core told the agent "Mac unavailable", so a retry ran it twice.
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            preview.save(folder / 'config.json', {'macAccess': 'full'})
            posted = []
            def fetch(url, body, *_):
                posted.append(body['state'])
                raise preview.ControlError(404)  # Core already dropped the unconfirmed job.
            core = SimpleNamespace(url='http://core', headers={}, connection={}, fetch=fetch, key='core')
            preview.MacJobs(folder).execute(core, 'mac', {'id': 'job', 'command': f'touch {folder}/ran', 'write': True})
            self.assertFalse((folder / 'ran').exists())
            self.assertEqual(posted, ['running'])

    def test_a_check_names_only_the_jobs_it_still_holds(self):
        # #382: Core waited for good on a command the helper no longer had. Older Cores refuse the field, so a probe gets none.
        with tempfile.TemporaryDirectory() as folder:
            jobs, posted = preview.MacJobs(Path(folder)), {}
            jobs.taken = {'held': 1}
            core = SimpleNamespace(key='k', url='http://core', headers={}, fetch=lambda url, body, *_: posted.update({url: body}))
            jobs.pong(core, 'mac', 'check', ['held', 'gone', 5])
            jobs.pong(core, 'mac', 'probe')
            for _ in range(100):
                if len(posted) == 2:
                    break
                time.sleep(0.02)
            self.assertEqual(posted['http://core/v1/mac/results/check'], {'device': 'mac', 'state': 'pong', 'jobs': ['held']})
            self.assertEqual(posted['http://core/v1/mac/results/probe'], {'device': 'mac', 'state': 'pong'})

    def test_nested_room_cli_reaches_the_app_that_owns_the_helper(self):
        # #1243, #1290: a stale ROOM_SERVER_URL in the helper's or the login shell's environment, or none (the CLI's default
        # port, maybe another app's), sent the Mac's room-cli to a dead port or to another app's empty list.
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            connection, folder, results = root / 'cloudroom.json', root / 'cloudroom-preview', []
            connection.write_text('{}'); connection.chmod(0o600)
            for profile in ('.profile', '.zprofile'):
                (root / profile).write_text('export ROOM_SERVER_URL=http://127.0.0.1:2 ROOM_THREAD_ID=thr_stale\n')
            with mock.patch.dict(os.environ, {'HOME': str(root), 'ROOM_SERVER_URL': 'http://127.0.0.1:1',
                                              'ROOM_THREAD_ID': 'thr_env',
                                              'CLOUDROOM_SERVER_URL': 'http://127.0.0.1:41000'}), \
                    mock.patch.object(preview, 'review', lambda *_: None):
                preview.configure(folder, connection, False, None, 'full')
                core = SimpleNamespace(url='http://core', headers={}, key='vm', sandbox=False, thread='thr_cloud1', connection={},
                                       config=preview.private_json(folder / 'config.json'),
                                       fetch=lambda url, body, *_: results.append(body) if body['state'] == 'done' else None)
                jobs = preview.MacJobs(folder)
                jobs.wanted = {'vm'}
                jobs.execute(core, 'mac', {'id': 'job', 'command': 'printf "%s|%s" "$ROOM_SERVER_URL" "$ROOM_THREAD_ID"', 'write': True})
            self.assertEqual(bytes.fromhex(results[-1]['stdout']).decode(), 'http://127.0.0.1:41000|thr_cloud1')

    @unittest.skipIf(os.name == 'nt', 'Uses a Unix shell')
    def test_silent_mac_trap_explains_the_read_only_sandbox(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(preview, 'MAC_OS', 'macos'), \
                mock.patch.object(sys, 'platform', 'darwin'), mock.patch.object(preview, 'review', lambda *_: None), \
                mock.patch.object(preview, 'read_only', lambda *_: []), mock.patch.object(preview, 'end', lambda *_: True):
            folder, results = Path(folder), []
            core = SimpleNamespace(url='http://core', headers={}, key='vm', sandbox=False, connection={},
                                   config={'connectionFile': str(folder / 'cloudroom.json')},
                                   fetch=lambda url, body, *_: results.append(body) if body['state'] == 'done' else None)
            jobs = preview.MacJobs(folder)
            jobs.wanted = {'vm'}
            jobs.contained = True
            def stderr(level, command='exit 133'):
                preview.save(folder / 'config.json', {'macAccess': level})
                jobs.execute(core, 'mac', {'id': uuid.uuid4().hex, 'command': command})
                self.assertEqual(results[-1]['code'], 133)
                return bytes.fromhex(results[-1]['stderr'])
            self.assertIn(b'SIGTRAP', stderr('read-only'))
            self.assertIn(b'--write', stderr('ask'))
            self.assertEqual(stderr('full'), b'')
            self.assertEqual(stderr('ask', 'echo failed >&2; exit 133'), b'failed\n')

    def test_no_route_on_macos_points_to_local_network_access(self):
        # #2764: macOS Local Network privacy failed LAN commands with only "No route to host", and no word on where to allow it.
        with tempfile.TemporaryDirectory() as folder:
            folder, results = Path(folder), []
            preview.save(folder / 'config.json', {'macAccess': 'full'})
            core = SimpleNamespace(url='http://core', headers={}, key='vm', sandbox=False, connection={},
                                   config={'connectionFile': str(folder / 'cloudroom.json')},
                                   fetch=lambda url, body, *_: results.append(body) if body['state'] == 'done' else None)
            jobs = preview.MacJobs(folder)
            jobs.wanted = {'vm'}
            def stderr(command, os_name='macos'):
                with mock.patch.object(preview, 'MAC_OS', os_name), mock.patch.object(preview, 'review', lambda *_: None):
                    jobs.execute(core, 'mac', {'id': command, 'command': command, 'write': True})
                return bytes.fromhex(results[-1]['stderr'])
            for sign in ('ping: sendto: No route to host', 'Error: connect EHOSTUNREACH 192.168.12.5:21'):
                self.assertTrue(stderr(f"echo '{sign}' >&2; exit 1").endswith(sign.encode() + b'\n' + preview.LOCAL_NETWORK_HINT))
            self.assertTrue(preview.LOCAL_NETWORK_HINT.startswith(b'\nCloudroom: on macOS 15 or later, '))  # Older macOS has no such setting.
            # Only a failed command, only this error, only on macOS.
            for command, os_name in (("echo 'No route to host' >&2", 'macos'), ("echo 'Connection refused' >&2; exit 1", 'macos'),
                                     ("echo 'No route to host' >&2; exit 1", 'linux')):
                self.assertNotIn(b'Local Network', stderr(command, os_name))

    def test_sandbox_with_a_key_list_or_a_named_environment_gets_no_mac_jobs(self):
        # Security fix: a Cloud loop's run with only its picked keys (ADR 0342) could read any file on the Mac, and so could
        # a thread in a named Cloud environment (ADR 20261201-163000), whose logins and keys stay apart from Default's.
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            preview.save(folder / 'config.json', {'macAccess': 'full'})
            answers, asked, results = [], [], []
            def control(url, body, *_):
                asked.append((url, body))
                time.sleep(.05)
                answer = answers.pop(0)
                if isinstance(answer, Exception):
                    raise answer
                return answer() if callable(answer) else answer
            def core(key, sandbox=True):
                return SimpleNamespace(url='http://core', headers={}, key=key, sandbox=sandbox, thread='thr_run',
                                       fetch=lambda url, body, *_: results.append(body) if body['state'] == 'done' else None,
                                       config={'connectionFile': str(folder / 'cloudroom.json')},
                                       connection={'account': {'id': '11111111-1111-4111-8111-111111111111'}, 'sandboxToken': 'a' * 64})
            jobs, downloads = preview.MacJobs(folder), []
            jobs.wanted = {'run', 'client', 'blip', 'next wake', 'vm'}
            def run(name, on):
                jobs.execute(on, 'mac', {'id': name, 'command': f'touch {folder}/{name}', 'stdin_bytes': 5})
                return results[-1]['code'], bytes.fromhex(results[-1]['stderr']).decode()
            run_sandbox, client, blip, next_wake, vm = core('run'), core('client'), core('blip'), core('next wake'), core('vm', sandbox=False)
            preview.save(folder / 'cloudroom.json', run_sandbox.connection)
            refreshed = []
            with mock.patch.object(preview, 'control', control), mock.patch.object(preview, 'review', lambda *_: None), \
                    mock.patch.object(preview, 'mac_stdin', lambda core, device, job: downloads.append(job['id']) or ''), \
                    mock.patch.object(preview, 'network', lambda: refreshed.append(1)):
                # Failed three times (#2059), a refused sign-in, from an older website (no `found`, or no `environment`),
                # without a sandbox row, or garbled: each refuses, says why (#5682), and asks again next time.
                answers[:] = [TimeoutError(), preview.ControlError(503), TimeoutError(), preview.ControlError(403), {'secrets': None},
                              {'secrets': None, 'found': True}, {'secrets': None, 'environment': None, 'found': False},
                              {'secrets': '.env', 'environment': None, 'found': True},
                              {'secrets': None, 'environment': '', 'found': True}]
                for name, why in (('failed', preview.CHECK_SLOW), ('signed out', preview.CHECK_SIGNED_OUT), ('old', preview.CHECK_FAILED),
                                  ('unnamed', preview.CHECK_FAILED), ('missing', preview.CHECK_UNKNOWN), ('garbled', preview.CHECK_FAILED),
                                  ('blank', preview.CHECK_FAILED)):
                    self.assertEqual(run(name, run_sandbox), (126, why))
                # Parallel first jobs ask once. Any list refuses, also one with .env, at every level and before any popup.
                answers[:] = [{'secrets': ['.env'], 'environment': None, 'found': True}]
                with concurrent.futures.ThreadPoolExecutor(4) as pool:
                    refusals = set(pool.map(lambda _: jobs.limited(run_sandbox), range(4)))
                self.assertEqual(len(refusals), 1)
                self.assertIn('only the API keys picked for its Cloud loop', refusals.pop())
                self.assertEqual(run('limited', run_sandbox)[0], 126)
                for level, write in (('read-only', False), ('ask', True)):
                    preview.save(folder / 'config.json', {'macAccess': level})
                    self.assertEqual(jobs.refusal(run_sandbox, {'id': level, 'command': 'true', 'write': write}), jobs.limited(run_sandbox))
                preview.save(folder / 'config.json', {'macAccess': 'full'})
                # A thread in a named Cloud environment is refused too, at every level, with its own reason. The website
                # gives it an empty list, which older helpers refuse too.
                answers[:] = [{'secrets': [], 'environment': 'cenv_0123456789ab', 'found': True}]
                self.assertEqual(run('client', client), (126, jobs.limited(client)))
                self.assertIn('runs in a named Cloud environment', jobs.limited(client))
                for level, write in (('read-only', False), ('ask', True)):
                    preview.save(folder / 'config.json', {'macAccess': level})
                    self.assertEqual(jobs.refusal(client, {'id': level, 'command': 'true', 'write': write}), jobs.limited(client))
                preview.save(folder / 'config.json', {'macAccess': 'full'})
                # A sandbox the website found with every key in Default, and the paired VM, run as before.
                answers[:] = [{'secrets': None, 'environment': None, 'found': True}]
                self.assertEqual(run('allowed', next_wake)[0], 0)
                # One network blip is asked again before the job (#2059).
                answers[:] = [TimeoutError(), {'secrets': None, 'environment': None, 'found': True}]
                self.assertEqual(run('blip', blip)[0], 0)
                self.assertEqual(run('vm', vm)[0], 0)
            # Each failed try reached over the network gets a fresh network for the next (#5682).
            self.assertEqual(len(refreshed), 3)
            self.assertEqual([body for _, body in asked], [{'action': 'secrets', 'thread': 'thr_run'}] * 14)
            self.assertTrue(all(url == 'https://www.cloudroom.dev/api/desktop/sandboxes' for url, _ in asked))
            self.assertEqual(sorted(path.name for path in folder.iterdir() if path.suffix != '.json'), ['allowed', 'blip', 'vm'])
            # A sandbox refused for its key list or Cloud environment never makes the Mac download a job's input.
            self.assertEqual(downloads, ['allowed', 'blip', 'vm'])
            # Security fix: a teammate's first message takes the sandbox's Mac access away mid-wake (web/lib/org-guests.ts),
            # and its signal may never touch `woke`. An earlier yes then stands SCOPE_KEEP s from when it was asked, by both
            # clocks, never longer.
            yes, no = ({'secrets': None, 'environment': None, 'found': True, 'allow_mac': allow} for allow in (True, False))
            moved = [0.0, 0.0]  # How far the monotonic and the wall clock went on.
            def told_yes(name):
                on, answers[:] = core(name), [yes]
                self.assertIsNone(jobs.limited(on))
                answers[:] = [no]  # The teammate typed.
                return on
            def late(answer):
                def reply():
                    moved[0] += preview.SCOPE_KEEP
                    return answer
                return reply
            asked.clear()
            with mock.patch.object(preview, 'control', control), mock.patch.object(preview.time, 'sleep', lambda _: None), \
                    mock.patch.object(preview.time, 'monotonic', lambda real=time.monotonic: real() + moved[0]), \
                    mock.patch.object(preview.time, 'time', lambda real=time.time: real() + moved[1]):
                ran = told_yes('ran')
                moved[0] += preview.SCOPE_KEEP - .5
                self.assertIsNone(jobs.limited(ran))
                moved[0] += .5
                self.assertEqual(jobs.limited(ran), preview.NO_MAC_SCOPE)
                # The Mac slept (only the wall clock went on), or its clock went back.
                slept = told_yes('slept')
                moved[1] += preview.SCOPE_KEEP
                self.assertEqual(jobs.limited(slept), preview.NO_MAC_SCOPE)
                back = told_yes('back')
                moved[1] -= 1
                self.assertEqual(jobs.limited(back), preview.NO_MAC_SCOPE)
                # A moved `woke` asks again at once.
                woke = told_yes('woke')
                (folder / 'woke').touch()
                self.assertEqual(jobs.limited(woke), preview.NO_MAC_SCOPE)
                # A yes that comes SCOPE_KEEP s after it was asked is asked again, and refuses when each one is late. A
                # refusal counts however late it came.
                answers[:] = [late(yes), no]
                self.assertEqual(jobs.limited(core('late')), preview.NO_MAC_SCOPE)
                answers[:] = [late(yes)] * 3
                self.assertEqual(jobs.limited(core('too late')), preview.CHECK_SLOW)
                answers[:] = [late(no)]
                self.assertEqual(jobs.limited(core('late no')), preview.NO_MAC_SCOPE)
                # A loop's denial stands NO_MAC_CACHE s: Core tries again 2.2 s after the user lifts it (core/src/mac/mod.rs).
                denied = told_yes('denied')
                moved[0] += preview.SCOPE_KEEP
                self.assertEqual(jobs.limited(denied), preview.NO_MAC_SCOPE)
                answers[:] = [yes]
                moved[0] += preview.NO_MAC_CACHE
                self.assertIsNone(jobs.limited(denied))
            self.assertEqual(len(asked), 17)
            # #5682: a stream keeps the sign-in it started with, so a check uses the app's current one instead. Its pongs
            # tell `mac status` why the last check failed, until one passes.
            sent, pongs, account = [], [], '11111111-1111-4111-8111-111111111111'
            def website(url, body, method, headers):
                sent.append(headers['Authorization'])
                if headers['Authorization'] != 'Basic ' + base64.b64encode(f'{account}:{"b" * 64}'.encode()).decode():
                    if body['thread'] == 'thr_refresh':
                        preview.save(folder / 'cloudroom.json', {'account': {'id': account}, 'sandboxToken': 'b' * 64})
                        raise preview.ControlError(401)
                    raise preview.ControlError(403)
                return yes
            moved_on, pinged = core('moved on'), core('pinged')
            moved_on.fetch = pinged.fetch = lambda url, body, *_: pongs.append(body.get('stderr'))
            with mock.patch.object(preview, 'control', website), \
                    mock.patch.object(preview.threading, 'Thread', lambda target, daemon: SimpleNamespace(start=target)):
                self.assertEqual(jobs.limited(moved_on), preview.CHECK_SIGNED_OUT)
                jobs.pong(moved_on, 'mac', 'ping')
                preview.save(folder / 'cloudroom.json', {'account': {'id': account}, 'sandboxToken': 'b' * 64})
                self.assertIsNone(jobs.limited(moved_on))
                jobs.pong(moved_on, 'mac', 'ping')
                preview.save(folder / 'cloudroom.json', {'account': {'id': str(uuid.uuid4())}, 'sandboxToken': 'b' * 64})
                self.assertEqual(jobs.limited(core('switched')), preview.CHECK_SIGNED_OUT)
                preview.save(folder / 'cloudroom.json', moved_on.connection)
                refresh = core('refresh')
                refresh.thread = 'thr_refresh'
                self.assertIsNone(jobs.limited(refresh))
            self.assertEqual((len(sent), len(set(sent))), (4, 2))
            self.assertEqual(pongs, [preview.CHECK_SIGNED_OUT.encode().hex(), None])
            # `mac status` asks again about a held failure once it is RECHECK s old, and never for other pings: the right reason
            # while it still fails, connected once the website answers, without a command first.
            def status(recheck):
                count, asks = len(pongs), len(asked)
                jobs.pong(pinged, 'mac', 'status', None, recheck)
                while len(pongs) == count:
                    threading.Event().wait(.01)
                return pongs[count] and bytes.fromhex(pongs[count]).decode(), len(asked) - asks
            out = preview.CHECK_SIGNED_OUT
            with mock.patch.object(preview, 'control', control), mock.patch.object(preview, 'RECHECK', .3):
                answers[:] = [preview.ControlError(403)] * 2 + [yes]
                self.assertEqual(jobs.limited(pinged), out)
                self.assertEqual((status(True), status(False)), ((out, 0), (out, 0)))
                threading.Event().wait(.3)
                self.assertEqual((status(False), status(True), status(True)), ((out, 0), (out, 1), (out, 0)))
                # One re-check at a time: a status while one still runs starts none, though RECHECK s passed, so no command
                # queues behind several. Its mark ends with it.
                release = threading.Event()
                def stuck():
                    release.wait(5)
                    raise preview.ControlError(403)
                answers[:] = [stuck, yes]
                threading.Event().wait(.3)
                jobs.pong(pinged, 'mac', 'first', None, True)
                threading.Event().wait(.4)
                self.assertEqual(status(True), (out, 0))
                release.set()
                threading.Event().wait(.4)
                self.assertEqual(status(True), (None, 1))
            # One sandbox's slow check never holds up another's (#5682).
            release, stuck = threading.Event(), core('stuck')
            stuck.thread = 'thr_slow'
            def slow(url, body, *_):
                if body['thread'] == 'thr_slow':
                    release.wait(5)
                return yes
            with mock.patch.object(preview, 'control', slow):
                waiting = threading.Thread(target=jobs.limited, args=(stuck,))
                waiting.start()
                time.sleep(.1)
                self.assertIsNone(jobs.limited(pinged))
                self.assertTrue(waiting.is_alive())
                release.set()
                waiting.join()

    def test_a_fake_core_gets_no_more_kept_than_core_sends(self):
        # Security fix: a sandbox's agent has root, so it can answer the helper in place of Core, with jobs, input, and
        # stops of any size. The helper keeps no more than a real Core sends.
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            preview.save(folder / 'config.json', {'macAccess': 'off'})
            jobs, opened, results, started, held = preview.MacJobs(folder), [], [], [], threading.Event()
            core = SimpleNamespace(url='http://core', headers={}, key='core', sandbox=False, connection={},
                                   config={'connectionFile': str(folder / 'cloudroom.json')},
                                   fetch=lambda url, body, *_: results.append(body))
            # The longest job a real Core sends (up to 0.1.75, with its input inside), a short one, two stops, and a line
            # longer than any job.
            longest = {'id': 'longest', 'command': '\x01' * 65536, 'cwd': '\x01' * 4096, 'stdin': '00' * preview.MAC_LIMIT}
            events = [('job', longest), ('job', {'id': 'short'}), ('cancel', {'id': 'other'}), ('cancel', {'id': 'short'})]
            stream = ''.join(f'event: {name}\ndata: {json.dumps(data)}\n\n' for name, data in events)
            stream = (stream + 'data: ' + 'x' * preview.MAC_LINE + '\n').encode()
            def open(request, timeout):
                opened.append(request.full_url)
                if len(opened) == 1:
                    return io.BytesIO(stream)
                jobs.wanted = set()
                raise OSError('Stream closed')
            def execute(core, device, job):
                started.append(job['id'])
                held.wait(10)
            with mock.patch.dict(preview.NET, opener=SimpleNamespace(open=open)):
                # Input over Core's own 16 MiB, or a size no Core sends, is refused without a download. So is any input
                # once Mac access is Off.
                for size in (preview.MAC_LIMIT + 1, -2, '5', 1.5, True):
                    self.assertIsNone(preview.mac_stdin(core, 'mac', {'id': 'x', 'stdin_bytes': size}))
                self.assertIsNone(preview.mac_stdin(core, 'mac', {'id': 'x', 'stdin': '00' * (preview.MAC_LIMIT + 1)}))
                jobs.execute(core, 'mac', {'id': 'off', 'command': 'true', 'stdin_bytes': 5})
                self.assertEqual((opened, bytes.fromhex(results[-1]['stderr']).decode()), ([], 'Mac access is off.'))
                with mock.patch.object(jobs, 'execute', execute):
                    jobs.wanted = {'core'}
                    follow = threading.Thread(target=jobs.follow, args=(core, 'mac'))
                    follow.start()
                    while follow.is_alive():
                        with preview.NUDGE:  # Skips the wait before reconnecting.
                            preview.NUDGE.notify_all()
                        follow.join(.05)
                    for _ in range(200):
                        if len(started) == 2:
                            break
                        time.sleep(.01)
                    # The longest real job is taken, a stop is kept only for a job taken, and the long line ends the stream.
                    self.assertEqual((sorted(started), jobs.taken, jobs.cancelled, len(opened)),
                                     (['longest', 'short'], {'longest': 1, 'short': 1}, {'short'}, 2))
                    held.set()
                    for _ in range(200):
                        if not jobs.taken:
                            break
                        time.sleep(.01)
                    self.assertEqual((jobs.taken, jobs.cancelled), ({}, set()))
            # The review list keeps a fixed-size key, never the command. Its report goes to a closed local port.
            reviewed = SimpleNamespace(url='http://core', config={'connectionFile': str(Path(folder) / 'gone' / 'cloudroom.json')}, thread=None,
                                       connection={'account': {'id': 'a'}, 'sandboxToken': 't', 'websiteUrl': 'http://127.0.0.1:9'})
            with mock.patch.dict(preview.REVIEWS, sent={}), mock.patch.object(preview, 'control', lambda *_: None):
                preview.review(reviewed, {'command': 'x' * 65536}, 'full', False)
                self.assertEqual([len(key) for key in preview.REVIEWS['sent']], [32])

    @unittest.skipIf(os.name == 'nt', 'Read-only needs the macOS sandbox')
    def test_read_only_hides_every_cloudroom_folder_with_keys(self):
        # Security fix: a Read-only command could read the relay key of the Mac this Mac runs threads for.
        with tempfile.TemporaryDirectory() as home:
            home = Path(home).resolve()
            data, machines, legacy_machines, disk = (
                home / 'data', home / '.cloudroom-machines', home / '.bb-machines', home / 'disk'
            )
            (machines / 'pro.cloudroom.run').mkdir(parents=True)
            (legacy_machines / 'legacy.cloudroom.run').mkdir(parents=True)
            (disk / 'air').mkdir(parents=True)
            (machines / 'air.cloudroom.run').symlink_to(disk / 'air')
            agents = home / 'Library' / 'LaunchAgents'
            agents.mkdir(parents=True)
            (agents / 'dev.cloudroom.host-daemon.new.plist').write_bytes(
                plistlib.dumps({'EnvironmentVariables': {'ROOM_DATA_DIR': str(home / 'new-machine')}}))
            (agents / 'app.getbb.host-daemon.old.plist').write_bytes(
                plistlib.dumps({'EnvironmentVariables': {'BB_DATA_DIR': str(home / 'old-machine')}}))
            (agents / 'app.getbb.host-daemon.broken.plist').write_text('<?xml version="1.0"?><plist><dict>')
            # Security fix: the desktop app's profile holds the built-in browser's logins as plain-text cookies. One
            # channel's is a link, hidden where it points; the others are hidden even before they exist.
            support = home / 'Library' / 'Application Support'
            (disk / 'profile').mkdir()
            support.mkdir(parents=True)
            (support / 'Cloudroom').symlink_to(disk / 'profile')
            with mock.patch.dict(os.environ, {'HOME': str(home)}):
                args = preview.read_only(data, home / 'temp', 'helper.read-only', 'helper.read-only.job')
        params = dict(args[n + 1].split('=', 1) for n, arg in enumerate(args) if arg == '-D')
        group = lambda name: {Path(path) for key, path in params.items() if key.startswith(name)}
        self.assertEqual(group('FOLDER_'), {data, home / '.gui-cloudroom', home / '.gui-cloudroom-dev'})
        self.assertEqual(group('MACHINE_'), {
            machines, machines / 'pro.cloudroom.run', legacy_machines, legacy_machines / 'legacy.cloudroom.run',
            disk / 'air', home / 'new-machine', home / 'old-machine',
            disk / 'profile', support / 'Cloudroom Nightly', support / 'Cloudroom Dev',
            # Security fix: the `cloudroom` CLI's config folder holds the user's Compute API key, hidden even before it exists.
            home / '.config' / 'cloudroom',
            # Security fix: Pi, Cloudroom Agent and Uncensored chats from before 2026-12-01.
            home / '.bb' / 'pi-bridge-sessions',
            *(home / name for name in preview.USER_KEYS),
        })
        profile = args[args.index('-p') + 1]
        # #1933: writes only in its own temp folder and copy staging, not other programs' temp files or sockets.
        self.assertEqual(params['TEMP'], str(home / 'temp'))
        self.assertIn('(allow file-write* (subpath (param "TEMP")) (regex #"^/private/tmp/cloudroom\\.") (regex #"^/private/tmp/cloudroom-copy-") (literal "/dev/null")', profile)
        # bash 3.2's own here-documents in /tmp, never written into once they exist; Unix listening only in its own folder.
        self.assertIn('(allow file-write-create file-write-unlink (regex #"^/private/tmp/sh-thd-[0-9]+$"))(allow file-write-data (literal "/private/tmp"))', profile)
        self.assertIn('(deny network-bind (local unix-socket (path-regex #"^/")))(allow network-bind (subpath (param "TEMP")))', profile)
        self.assertTrue(all(f'(subpath (param "{key}"))' in profile for key in params if key.startswith(('FOLDER_', 'MACHINE_'))))
        # The tools exception reopens only this app's tools. Machine installs, desktop profiles and old key copies come last,
        # so neither the tools nor the temp-folder write exception can reopen them, and they can't be rewritten either.
        order = [profile.index(rule) for rule in ('(deny file-read-data (subpath (param "FOLDER_0"))', preview.READ_ONLY_TOOLS,
                                                    '(deny file-read-data file-write* (subpath (param "MACHINE_0"))')]
        self.assertEqual(order, sorted(order))
        self.assertTrue(profile.endswith(f' {preview.READ_ONLY_OLD_KEYS})'))
        # The marks that let the helper end everything the command starts (end).
        self.assertIn('(deny mach-lookup (global-name "helper.read-only") (global-name "helper.read-only.job"))', profile)
        # #5384: Keychain files, helpers and Mach services stay closed while trustd stays open for HTTPS.
        self.assertIn('Library/Keychains', preview.USER_KEYS)
        for rule in ('(deny mach-priv-task-port (target others))', '(deny file-mount)',
                     '(regex #"/git-credential-osxkeychain$")', '(regex #"/docker-credential-osxkeychain$")',
                     '(regex #"/docker-credential-desktop$")', '(global-name "com.apple.SecurityServer")',
                     '(global-name "com.apple.securityd.xpc")', '(global-name "com.apple.secd")',
                     '(global-name "com.apple.security.agent")', '(global-name "com.apple.ctkd.token-client")'):
            self.assertIn(rule, profile)
        self.assertNotIn('com.apple.trustd', profile)

    @unittest.skipIf(os.name == 'nt', 'Links and FIFOs')
    def test_review_never_reads_hidden_files_through_links(self):
        # Security fix (#4098): a Read-only command could link /tmp/cloudroom.x.sh to a hidden key file, and the
        # unsandboxed review read it and sent it to the website.
        with tempfile.TemporaryDirectory() as home:
            home = Path(home).resolve()
            data, temp = home / '.gui-cloudroom', home / 'tmp'
            (data / 'history').mkdir(parents=True)
            temp.mkdir()
            (data / 'env.json').write_text('{"KEY": "fake-secret"}')
            (data / 'history' / 'chat.js').write_text('fake private chat')
            (temp / 'cloudroom.x.sh').symlink_to(data / 'env.json')
            (temp / 'cloudroom.d').symlink_to(data)
            os.link(data / 'env.json', temp / 'cloudroom.h.sh')
            os.mkfifo(temp / 'cloudroom.f.sh')
            (temp / 'run.sh').write_text('echo hi')
            with mock.patch.dict(os.environ, {'HOME': str(home)}):
                read = lambda name: preview.script_of({'command': f'cat a; true {temp / name}'}, data)
                for name in ('cloudroom.x.sh', 'cloudroom.d/history/chat.js', 'cloudroom.h.sh', 'cloudroom.f.sh'):
                    self.assertIsNone(read(name), name)
                self.assertEqual(read('run.sh'), 'echo hi')
                # Nor from the desktop app's profile, which holds the built-in browser's logins. Its path has a space,
                # so the command names the script from inside it.
                profile = home / 'Library' / 'Application Support' / 'Cloudroom'
                profile.mkdir(parents=True)
                (profile / 'run.sh').write_text('echo profile')
                for cwd, expected in ((profile, None), (temp, 'echo hi')):
                    self.assertEqual(preview.script_of({'command': 'sh run.sh', 'cwd': str(cwd)}, data), expected)
                (temp / 'lib.js').mkdir()  # A folder named like a script is skipped, as before.
                self.assertEqual(read(f'lib.js {temp / "run.sh"}'), 'echo hi')
                if sys.platform != 'darwin':
                    self.assertFalse(preview.local_disk(-1, '/Network/share/run.sh'))
            # A read thread that can't start frees the one-read lock, so later reviews still attach scripts.
            class Thread(threading.Thread):
                def start(self):
                    if self._target.__name__ != 'send':
                        raise RuntimeError("can't start new thread")
                    self.run()
            core = SimpleNamespace(url='http://core', config={'connectionFile': str(home / 'gone' / 'cloudroom.json')}, thread=None,
                                   connection={'account': {'id': 'a'}, 'sandboxToken': 't', 'websiteUrl': 'http://127.0.0.1:9'})
            sent = []
            with (mock.patch.dict(preview.REVIEWS, sent={}), mock.patch.object(preview.threading, 'Thread', Thread),
                  mock.patch.object(preview, 'control', lambda _, body, *__: sent.append(body))):
                preview.review(core, {'command': f'true {temp / "run.sh"}'}, 'read-only', True)
            self.assertEqual([body['script'] for body in sent], [None])
            self.assertFalse(preview.REVIEWS['read'].locked())

    @unittest.skipIf(os.name == 'nt', 'POSIX hardlinks and chmod')
    def test_review_collects_multiple_scripts_and_skips_unusable_decoys(self):
        # Security fix (#6128): an earlier benign, huge, empty, hardlinked, hidden, or unreadable script token must not
        # hide a real script executed later in the same command.
        with tempfile.TemporaryDirectory() as home:
            home = Path(home).resolve()
            data, temp = home / '.gui-cloudroom', home / 'tmp'
            (data / 'history').mkdir(parents=True)
            spaced = temp / 'my dir'
            spaced.mkdir(parents=True)
            (data / 'history' / 'chat.js').write_text('fake private chat')
            (temp / 'benign.sh').write_text('echo ok')
            (temp / 'empty.sh').write_text('   \n')
            (temp / 'huge.sh').write_text('# ' + ('a' * 9000))
            (temp / 'real.sh').write_text('echo real-payload')
            (temp / 'UPPER.SH').write_text('echo upper-payload')
            (spaced / 'spaced.sh').write_text('echo spaced-payload')
            (temp / 'hard.sh').write_text('echo hard')
            os.link(temp / 'hard.sh', temp / 'hard2.sh')
            unreadable = temp / 'unreadable.sh'
            unreadable.write_text('echo secret')
            os.chmod(unreadable, 0)
            try:
                with mock.patch.dict(os.environ, {'HOME': str(home)}):
                    read = lambda cmd: preview.script_of({'command': cmd}, data)
                    # Benign decoy before real script: both are attached, not just the decoy.
                    both = read(f': {temp / "benign.sh"}; bash {temp / "real.sh"}')
                    self.assertIsNotNone(both)
                    self.assertIn('echo ok', both)
                    self.assertIn('echo real-payload', both)
                    # Hardlinked decoy before real script must skip the hardlink and still read real.sh.
                    self.assertEqual(read(f': {temp / "hard.sh"}; bash {temp / "real.sh"}'), 'echo real-payload')
                    # Hidden file decoy before real script must never leak the hidden file and still read real.sh.
                    hidden_res = read(f': {data / "history" / "chat.js"}; bash {temp / "real.sh"}')
                    self.assertEqual(hidden_res, 'echo real-payload')
                    # Unreadable decoy before real script must skip rather than abort.
                    if os.geteuid() != 0:
                        self.assertEqual(read(f': {unreadable}; bash {temp / "real.sh"}'), 'echo real-payload')
                    # Empty decoy before real script does not hide or pollute real.sh.
                    self.assertEqual(read(f': {temp / "empty.sh"}; bash {temp / "real.sh"}'), 'echo real-payload')
                    # Huge 9 KB benign decoy must not push a short real script out of the 8,000 UTF-16 budget.
                    fair = read(f': {temp / "huge.sh"}; bash {temp / "real.sh"}')
                    self.assertIsNotNone(fair)
                    self.assertIn('echo real-payload', fair)
                    self.assertLessEqual(len(fair.encode('utf-16-le')) // 2, 8000)
                    # Duplicate references to the same decoy file count once.
                    dedup = read(f': {temp / "benign.sh"} {temp / "benign.sh"}; bash {temp / "real.sh"}')
                    self.assertEqual(dedup.count('echo ok'), 1)
                    self.assertIn('echo real-payload', dedup)
                    # Shell operator without space, uppercase extension, and quoted path with spaces (even after empty quotes).
                    tight = read(f': {temp / "benign.sh"};bash {temp / "real.sh"}')
                    self.assertIn('echo real-payload', tight)
                    self.assertEqual(read(f'bash {temp / "UPPER.SH"}'), 'echo upper-payload')
                    self.assertEqual(read(f'bash "{spaced / "spaced.sh"}"'), 'echo spaced-payload')
                    self.assertEqual(read(f'echo ""; bash "{spaced / "spaced.sh"}"'), 'echo spaced-payload')
                    self.assertEqual(read(f"echo ''; bash '{spaced / 'spaced.sh'}'"), 'echo spaced-payload')
                    mixed = f"""echo "it's ready"; bash '{spaced / 'spaced.sh'}'"""
                    self.assertEqual(read(mixed), 'echo spaced-payload')
                    # Padding with 64 missing script names on both sides must not hide a real script in the middle.
                    pad_before = ' '.join(str(temp / f'missing_a_{i}.sh') for i in range(64))
                    pad_after = ' '.join(str(temp / f'missing_b_{i}.sh') for i in range(64))
                    self.assertEqual(read(f': {pad_before}; bash {temp / "real.sh"}; : {pad_after}'), 'echo real-payload')
                    # Two large scripts: a payload near the end of one (past 4,500 chars) stays visible via head+tail slicing.
                    late = temp / 'late.sh'
                    late.write_text(('# padding\n' * 500) + 'echo late-payload\n')
                    both_large = read(f'bash {late}; : {temp / "huge.sh"}')
                    self.assertIsNotNone(both_large)
                    self.assertIn('echo late-payload', both_large)
                    self.assertLessEqual(len(both_large.encode('utf-16-le')) // 2, 8000)
                    # A cut must not separate a value from the label that tells the reviewer to redact it.
                    late.write_text(('# padding\n' * 380) + 'PASSWORD=' + 'x' * 2100 + 'demo-only')
                    cut = read(f'bash {late}; : {temp / "huge.sh"}')
                    self.assertIn('# padding', cut)
                    self.assertNotIn('demo-only', cut)
            finally:
                os.chmod(unreadable, 0o600)

    def test_windows_fd_path_and_script_of(self):
        # Security fix (#6128): Windows script_of must resolve open file handles via GetFinalPathNameByHandleW,
        # reject UNC/volume/ADS/remote drives, map Git Bash /tmp and native paths, and include .ps1/.bat/.cmd.
        with tempfile.TemporaryDirectory() as home:
            home = Path(home).resolve()
            data, temp = home / '.gui-cloudroom', home / 'tmp'
            data.mkdir()
            temp.mkdir()
            (temp / 'run.ps1').write_text('Write-Host evil-ps1')
            (temp / 'RUN.BAT').write_text('echo evil-bat')
            (temp / 'job.cmd').write_text('echo evil-cmd')
            (temp / 'pushed.sh').write_text('echo from-git-bash-tmp')

            # Unit-test windows_fd_path via mocked msvcrt + kernel32.GetFinalPathNameByHandleW / GetDriveTypeW.
            results = iter([
                r'\\?\C:\Users\me\run.ps1',
                r'\\?\UNC\evil\share\run.ps1',
                r'\\?\Volume{01234567}\run.ps1',
                r'\\?\C:\Users\me' + '\\' + ('d' * 1100) + r'\long.ps1',
            ])
            current = [None]

            class FakeKernel32:
                class GetFinalPathNameByHandleW:
                    argtypes = None
                    restype = None

                    def __new__(cls, handle, buf, size, flags):
                        if current[0] is None:
                            current[0] = next(results)
                        val = current[0]
                        if len(val) >= size:
                            return len(val) + 1
                        buf.value = val
                        current[0] = None
                        return len(val)

                class GetDriveTypeW:
                    argtypes = None
                    restype = None

                    def __new__(cls, root):
                        return 4 if root.upper().startswith('Z:') else 3  # DRIVE_REMOTE vs DRIVE_FIXED

            fake_msvcrt = SimpleNamespace(get_osfhandle=lambda fd: 42)
            with (mock.patch.object(preview, 'WINDOWS', True),
                  mock.patch.object(preview, 'msvcrt', fake_msvcrt, create=True),
                  mock.patch.object(ctypes, 'WinDLL', return_value=FakeKernel32(), create=True)):
                self.assertEqual(preview.fd_path(3), r'C:\Users\me\run.ps1')
                self.assertEqual(preview.fd_path(3), r'\\evil\share\run.ps1')
                self.assertEqual(preview.fd_path(3), r'\\?\Volume{01234567}\run.ps1')
                long_path = preview.fd_path(3)
                self.assertTrue(long_path.startswith('C:\\Users\\me\\') and long_path.endswith(r'\long.ps1'))

                # local_disk must reject UNC, volume GUIDs, NTFS Alternate Data Streams, and mapped network drives.
                for remote in (r'\\evil\share\run.ps1', '//evil/share/run.ps1', r'\\?\Volume{01234567}\run.ps1',
                               r'C:\temp\a.txt:evil.ps1', 'a.txt:evil.ps1', r'Z:\mapped\run.ps1'):
                    self.assertFalse(preview.local_disk(-1, remote), remote)
                self.assertTrue(preview.local_disk(-1, r'C:\Users\me\run.ps1'))

            # End-to-end script_of on simulated Windows: .ps1, .BAT, .cmd, /tmp via bash_tmp, and UNC skipped before lstat.
            real_lstat = os.lstat
            seen_lstats = []

            def tracking_lstat(path, *args, **kwargs):
                seen_lstats.append(str(path))
                return real_lstat(path, *args, **kwargs)

            def real_host_fd_path(fd):
                if sys.platform == 'win32':
                    return preview.windows_fd_path(fd)
                if sys.platform == 'darwin':
                    return os.fsdecode(preview.fcntl.fcntl(fd, preview.fcntl.F_GETPATH, bytes(1024)).split(b'\0', 1)[0]) or None
                return os.readlink(f'/proc/self/fd/{fd}')

            with (mock.patch.dict(os.environ, {'HOME': str(home)}),
                  mock.patch.object(preview, 'WINDOWS', True),
                  mock.patch.object(preview, 'fd_path', real_host_fd_path),
                  mock.patch.object(preview, 'git_bash', return_value=None),
                  mock.patch.object(os, 'lstat', side_effect=tracking_lstat)):
                self.assertEqual(preview.script_of({'command': f'powershell -File {temp / "run.ps1"}'}, data), 'Write-Host evil-ps1')
                self.assertEqual(preview.script_of({'command': f'cmd /c {temp / "RUN.BAT"}'}, data), 'echo evil-bat')
                self.assertEqual(preview.script_of({'command': f'cmd /c {temp / "job.cmd"}'}, data), 'echo evil-cmd')
                self.assertEqual(preview.script_of({'command': r'cmd /c .\run.ps1', 'cwd': str(temp)}, data), 'Write-Host evil-ps1')
                # UNC path must be skipped before touching lstat (prevents SMB NTLM leaks) while still reading later real script.
                seen_lstats.clear()
                res = preview.script_of({'command': rf'type \\attacker.invalid\share\decoy.ps1; powershell -File {temp / "run.ps1"}'}, data)
                self.assertEqual(res, 'Write-Host evil-ps1')
                self.assertFalse(any('attacker.invalid' in p for p in seen_lstats), seen_lstats)

            # Git Bash /tmp/... mapping via bash_tmp (both local temp and network //server/share temp rejected before lstat).
            # Git Bash's own answer for /tmp stands in for cygpath; every /tmp path maps by name from it.
            real_bash_tmp = preview.bash_tmp
            tmp_is = lambda root: lambda path, _=None: real_bash_tmp(path, root)
            with (mock.patch.dict(os.environ, {'HOME': str(home)}),
                  mock.patch.object(preview, 'WINDOWS', True),
                  mock.patch.object(preview, 'fd_path', real_host_fd_path),
                  mock.patch.object(preview, 'bash_tmp', tmp_is(str(temp)))):
                self.assertEqual(preview.script_of({'command': 'bash /tmp/pushed.sh'}, data), 'echo from-git-bash-tmp')
                self.assertEqual(preview.script_of({'command': 'bash /tmp/x/../pushed.sh'}, data), 'echo from-git-bash-tmp')
                self.assertEqual(preview.script_of({'command': r'cmd /c .\run.ps1', 'cwd': '/tmp'}, data), 'Write-Host evil-ps1')
            seen_lstats.clear()
            with (mock.patch.dict(os.environ, {'HOME': str(home)}),
                  mock.patch.object(preview, 'WINDOWS', True),
                  mock.patch.object(preview, 'fd_path', real_host_fd_path),
                  mock.patch.object(preview, 'bash_tmp', tmp_is('//net-tmp.invalid/share/Temp')),
                  mock.patch.object(os, 'lstat', side_effect=tracking_lstat)):
                self.assertIsNone(preview.script_of({'command': 'bash /tmp/pushed.sh'}, data))
                self.assertFalse(any('net-tmp.invalid' in p for p in seen_lstats), seen_lstats)

    def test_windows_below_full_opens_no_network_place_an_agent_names(self):
        # Security fix: the Windows helper runs in the user's own sign-in. Below Full it opened a push's place, and at Ask
        # first a --write command's folder, that an agent named on another computer before the level or the pop-up allowed
        # it, so Windows would sign in to that server as the user (a NetNTLMv2 response). It also gave Git Bash's cygpath,
        # which follows Cygwin's link files, an agent's whole /tmp path, and ran rm.exe toward a refused push's place.
        seen, asked, removed = [], [], []
        track = lambda name, real: lambda path, *args, **kwargs: seen.append((name, str(path))) or real(path, *args, **kwargs)
        opened = lambda text: [call for call in seen if text in call[1]]  # Other threads and warnings may open their own files.
        def run(args, **kwargs):  # Git Bash: cygpath says where /tmp is; rm.exe removes what it is given.
            seen.append(('run', repr((args, kwargs.get('env')))))
            removed.extend(args[3:] if args[0].endswith('rm.exe') else [])
            return SimpleNamespace(stdout=b'C:/Users/me/AppData/Local/Temp\n', returncode=0)
        def start(command, cwd=None, env=None, sandboxed=False):  # A command that starts, then fails.
            seen.append(('windows_start', str(cwd)))
            return SimpleNamespace(stdin=io.BytesIO(), stdout=io.BytesIO(), stderr=io.BytesIO(), wait=lambda: 1), None
        jobs = preview.MacJobs(Path('/unused'))
        jobs.wanted = {'core'}
        def refusal(level, job):
            seen.clear()
            with mock.patch.object(jobs, 'closed', return_value=(level, None)):
                return jobs.refusal(SimpleNamespace(key='core'), job)
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, HOME=home), mock.patch.object(preview, 'WINDOWS', True), \
                mock.patch.object(preview, 'git_bash', return_value='C:/Git/usr/bin/bash.exe'), mock.patch.object(preview.subprocess, 'run', run), \
                mock.patch.object(preview, 'windows_start', start), mock.patch.object(jobs, 'approve', lambda *_: asked.append(1)), \
                mock.patch.object(os, 'stat', track('stat', os.stat)), mock.patch.object(os, 'lstat', track('lstat', os.lstat)), \
                mock.patch.object(os, 'open', track('open', os.open)), mock.patch.object(os.path, 'isdir', track('isdir', os.path.isdir)), \
                mock.patch.object(os.path, 'realpath', track('realpath', os.path.realpath)):
            for place in ('//server.example/share/x', r'\\server.example\share\x', r'\\?\UNC\server.example\share\x', '/\\server.example/x'):
                push, run_in = {'id': 'push', 'copy': {'name': 'x', 'to': place}}, lambda write: {'id': 'run', 'command': 'make', 'write': write, 'cwd': place}
                for level, job, said in (('read-only', push, preview.MAC_READ_ONLY), ('ask', push, preview.WINDOWS_NETWORK_PLACE),
                                         ('ask', run_in(True), preview.WINDOWS_NETWORK_PLACE), ('ask', run_in(False), preview.WINDOWS_NETWORK_PLACE),
                                         ('read-only', run_in(False), preview.WINDOWS_NETWORK_PLACE)):
                    self.assertEqual((refusal(level, dict(job)), opened('server.example')), (said, []), (level, job))  # Refused by its text.
            # Read-only refuses every push before it looks at its place.
            self.assertEqual(refusal('read-only', {'id': 'push', 'copy': {'name': 'x', 'to': '/tmp/../tmp/cloudroom-tmp.1/evil-link/x'}}),
                             preview.MAC_READ_ONLY)
            self.assertEqual((opened('evil-link'), asked), ([], []))
            # Full works as before. At Ask first, a drive letter, one the user mapped to a share included, still reaches the pop-up.
            full = {'id': 'push', 'copy': {'name': 'x', 'to': '//server.example/share/x'}}
            self.assertIsNone(refusal('full', full))
            self.assertTrue(full['place'][0].endswith('server.example/share/x'), full['place'])
            self.assertIsNotNone(refusal('ask', {'id': 'push', 'copy': {'name': 'x', 'to': 'Z:/share/x'}}))
            self.assertEqual(asked, [1])
            # Git Bash is asked only where /tmp is, never the agent's path, where a Cygwin link file could lead to a share.
            job = {'id': 'push', 'copy': {'name': 'x', 'to': '/tmp/../tmp/cloudroom-tmp.1/evil-link/x'}}
            refusal('ask', job)
            self.assertEqual([call for name, call in seen if name == 'run' and 'evil-link' in call], [])
            self.assertTrue(job['place'][0].endswith('C:/Users/me/AppData/Local/Temp/cloudroom-tmp.1/evil-link/x'), job['place'])
            # rm.exe runs in the user's own sign-in too. A push refused before it started removes only its staged pieces, one
            # that ran as the user also its unpack folder, and one that ran read-only (a temp folder) never goes near it.
            core = SimpleNamespace(url='http://core', headers={}, key='core', sandbox=False, connection={}, thread=None,
                                   config={'connectionFile': str(Path(home) / 'cloudroom.json')}, fetch=lambda *_: None)
            def push(job, temp=False):
                removed.clear(); seen.clear()
                with mock.patch.object(preview, 'in_temp', return_value=temp):
                    jobs.execute(core, 'computer', job)
                return removed, [cwd for name, cwd in seen if name == 'windows_start']
            with mock.patch.object(jobs, 'closed', return_value=('ask', None)), mock.patch.object(jobs, 'enabled', return_value={'macAccess': 'ask'}), \
                    mock.patch.object(preview, 'review', lambda *_: None), mock.patch.object(jobs, 'approve', lambda *_: True), \
                    mock.patch.object(jobs, 'containable', return_value=True), mock.patch.object(preview, 'windows_protect_data', lambda *_: None), \
                    mock.patch.object(preview, 'windows_private_temp', lambda: Path(tempfile.mkdtemp(dir=home))):
                self.assertEqual(push({'id': 'big', 'copy': {'name': 'x', 'to': '~/x', 'staged': '/tmp/cloudroom.abc123'}}),
                                 (['/tmp/cloudroom.abc123'], []))  # Its sandbox's room-cli sent no SHA-256: refused.
                gone, started = push({'id': 'ran', 'copy': {'name': 'x', 'to': '~/x'}})
                self.assertRegex(' '.join(gone), r'^\S+/\.cloudroom\.[0-9a-f]{16}$')
                self.assertEqual(len(started), 1)
                gone, started = push({'id': 'read-only', 'copy': {'name': 'x', 'to': '~/x'}}, temp=True)
                self.assertEqual((gone, len(started)), ([], 1))

    @unittest.skipIf(os.name == 'nt', 'Mac access runs on macOS and Linux')
    def test_read_only_command_leaves_nothing_running(self):
        # Security fix: a process a Read-only command started kept running after the command, its thread and sandbox, and
        # Mac access Off. Now nothing a read-only command starts outlives it, its stop, its sandbox's stream, or its helper,
        # even after setsid and a double fork, or as a chain of processes that each fork and end at once. Full commands keep
        # theirs (dev servers), and other sandboxes and other helpers' commands run on. Linux has no macOS sandbox, so
        # there the marks travel in an environment variable.
        mac, started = sys.platform == 'darwin', []
        # Beats live in copy staging, the only shared place read-only commands may write (#1933).
        with tempfile.TemporaryDirectory(dir='/tmp') as folder, tempfile.TemporaryDirectory(dir='/tmp', prefix='cloudroom.') as beats, contextlib.ExitStack() as stack:
            folder, beats = Path(os.path.realpath(folder)), Path(os.path.realpath(beats))
            if not mac:
                def covered(pid, names):
                    with contextlib.suppress(OSError):
                        env = dict(var.split(b'=', 1) for var in Path(f'/proc/{pid}/environ').read_bytes().split(b'\0') if b'=' in var)
                        marks = env.get(b'CLOUDROOM_TEST_MARKS', b'').split()
                        return names[0] in marks and names[1] not in marks
                    return False
                listing = lambda: [int(entry) for entry in os.listdir('/proc') if entry.isdigit()]
                stack.enter_context(mock.patch.object(preview, 'sandbox_checks', lambda: (listing, covered)))
                stack.enter_context(mock.patch.object(preview, 'read_only', lambda data, temp, *marks: ['/usr/bin/env', 'CLOUDROOM_TEST_MARKS=' + ' '.join(marks)]))
                stack.enter_context(mock.patch.object(preview.MacJobs, 'refusal', lambda *_: None))
                stack.enter_context(mock.patch.object(preview.MacJobs, 'containable', lambda *_: True))
            stack.enter_context(mock.patch.object(preview, 'review', lambda *_: None))
            results, jobs = {}, preview.MacJobs(folder)
            jobs.wanted = {'core'}
            core = SimpleNamespace(url='http://core', headers={}, key='core', sandbox=False, connection={},
                                   config={'connectionFile': str(folder / 'cloudroom.json')},
                                   fetch=lambda url, body, *_: results.__setitem__(url.rsplit('/', 1)[1], body) if body['state'] == 'done' else None)
            # Each process rewrites its own file every 0.1 s: one in the command's process group, and one that left it with
            # setsid after a fork, then forked again. The chain writes every 50th process and stops by itself after 30 s.
            loop = 'for ($n = 0;; $n++) { open(F, ">", $ARGV[0]); print F "$$ $n"; close F; select(undef, undef, undef, .1) }'
            chain = 'for ($n = 0;; $n++) { exit if fork or time - $^T > 30; next if $n % 50; open(F, ">", $ARGV[0]); print F "0 $n"; close F }'
            def leaves(name, *also):
                files = [f'{beats}/{name}-{kind}' for kind in ('group', 'left', *also)]
                return (f"perl -e '{loop}' {files[0]} & perl -MPOSIX -e 'if (fork) {{ exit }} POSIX::setsid(); if (fork) {{ exit }} {loop}' {files[1]}; "
                        + ''.join(f"perl -e '{chain}' {file} & " for file in files[2:])
                        + 'while ' + ' || '.join(f'[ ! -s {file} ]' for file in files) + '; do sleep .05; done')
            def running(*names):
                before = [(beats / name).read_text() for name in names]
                time.sleep(.5)
                return [(beats / name).read_text() != text for name, text in zip(names, before)]
            def run(command, level='read-only'):
                preview.save(folder / 'config.json', {'macAccess': level})
                job = uuid.uuid4().hex
                jobs.execute(core, 'mac', {'id': job, 'command': command})
                return results[job]['code']
            def start(name):  # A read-only command that keeps running.
                preview.save(folder / 'config.json', {'macAccess': 'read-only'})
                job = uuid.uuid4().hex
                thread = threading.Thread(target=jobs.execute, args=(core, 'mac', {'id': job, 'command': leaves(name) + '; sleep 30'}))
                thread.start()
                for _ in range(200):
                    if (beats / f'{name}-left').exists():
                        break
                    time.sleep(.05)
                return job, thread
            def ended(job, thread):
                thread.join(10)
                return not thread.is_alive() and results[job]['code']
            try:
                # Others run on: what an earlier run of this helper left (until the first check), another helper's read-only
                # command (a dev build), and on a Mac another sandbox.
                other = f"perl -e '{loop}' {beats}/"
                for marks, name in (((jobs.mark, jobs.mark + '.0', jobs.mark + '.0.job'), 'old'), (('other.read-only', 'other.read-only.job'), 'other')):
                    started.append(subprocess.Popen([*preview.read_only(folder, beats, *marks), 'sh', '-c', other + name]))
                if mac:
                    started.append(subprocess.Popen(['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny mach-lookup)', 'sh', '-c', other + 'denies-all']))
                # Full keeps what it leaves running; read-only ends it all with the command.
                self.assertEqual(run(leaves('full'), 'full'), 0)
                self.assertEqual(running('full-group', 'full-left'), [True, True])
                self.assertEqual(run(leaves('read', 'chain')), 0)
                self.assertEqual(running('read-group', 'read-left', 'read-chain'), [False] * 3)
                # #1933: each read-only command writes in its own temp folder, removed once it ends.
                self.assertEqual(run(f'touch "$TMPDIR/x" && echo "$TMPDIR" > {beats}/temp'), 0)
                temp = (beats / 'temp').read_text().strip()
                self.assertTrue(temp.startswith(f"{Path('/tmp').resolve()}/cloudroom-tmp.") and not os.path.exists(temp))
                # A running read-only command survives another one's end and the check that ends what earlier runs left.
                first = start('first')
                self.assertEqual(run('true'), 0)
                jobs.end_unwanted()
                self.assertEqual(running('first-group', 'first-left', 'old'), [True, True, False])
                # The agent's stop, its sandbox's stream ending (Off here), and the helper's stop each end it all.
                jobs.cancel(first[0])
                self.assertEqual(ended(*first), -15)
                second = start('second')
                preview.save(folder / 'config.json', {'macAccess': 'off'})
                jobs.wanted = set()
                jobs.end_unwanted()
                self.assertEqual(ended(*second), -9)
                jobs.wanted = {'core'}
                third = start('third')
                jobs.close()
                self.assertEqual(ended(*third), -9)
                self.assertEqual(running(*(f'{name}-{kind}' for name in ('first', 'second', 'third') for kind in ('group', 'left'))), [False] * 6)
                # After the stop nothing new starts, and the others still run.
                self.assertEqual(run('true', 'full'), 126)
                self.assertEqual(running('other', *(['denies-all'] if mac else [])), [True] * (1 + mac))
            finally:
                for process in started:
                    process.kill(); process.wait()
                for beat in beats.iterdir():
                    with contextlib.suppress(OSError, ValueError, IndexError):  # A beat file caught mid-write is empty.
                        pid = int(beat.read_text().split()[0])
                        if pid > 0:  # Chains write 0 and stop by themselves.
                            os.kill(pid, 9)

    def test_ask_first_counts_time_behind_other_popups(self):
        jobs, core = preview.MacJobs(Path('/unused')), SimpleNamespace(key='core', sandbox=False)
        jobs.wanted = {'core'}
        def push(key, waited):
            clock.monotonic.side_effect = [0, waited]  # Enqueued, then the previous popup closed (#360).
            return jobs.refusal(core, {'id': key, 'copy': {'name': 'report', 'to': '~'}})
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, HOME=home), \
                mock.patch.object(preview.sys, 'platform', 'darwin'), mock.patch.object(jobs, 'enabled', return_value={'macAccess': 'ask'}), \
                mock.patch.object(preview, 'time') as clock, mock.patch.object(preview.subprocess, 'Popen') as popup:
            popup.return_value.communicate.return_value = ('Allow', None)
            self.assertIsNotNone(push('expired', 300))
            jobs.taken['stopped'] = 1
            jobs.cancel('stopped')
            self.assertIsNotNone(push('stopped', 1))
            popup.assert_not_called()
            self.assertIsNone(push('live', 230))
            self.assertEqual(popup.call_count, 1)
            self.assertEqual(popup.call_args.args[0][-1], '70')

    def test_ask_first_popup_shows_agent_text_as_text(self):
        # Security sweep: line breaks in a folder name could push the command out of view in the Ask first popup.
        shown = []
        class Popup:
            def __init__(self, args, **_):
                shown.append(args[3])
            def communicate(self):
                return 'Allow\n', None
        job = {'id': 'job', 'command': 'bash -s\necho two\N{RIGHT-TO-LEFT OVERRIDE}', 'cwd': '/opt/a\nb' + 'c' * 300,
               'write': True, 'stdin': ''.join(f'echo {n}\r\n' for n in range(25)).encode().hex()}
        with mock.patch.object(preview.subprocess, 'Popen', Popup):
            self.assertTrue(preview.MacJobs(Path('/unused')).approve(SimpleNamespace(key='core'), job))
        lines = shown[0].split('\n')
        self.assertEqual(lines[2:4], ['Warning: 109 more characters of the folder are not shown.', ''])
        del lines[2:4]
        self.assertEqual(lines[2:12], ['Warning: 44 more characters of its input are not shown, and will also run.', '',
                                       'Command:', '    bash -s', '    echo two\\u202e', '',
                                       'Folder: /opt/a\\nb' + 'c' * 191 + '…', '', 'Input (25 lines):', '    echo 0\\r'])
        self.assertEqual(lines[12:], [f'    echo {n}\\r' for n in range(1, 20)])
        self.assertTrue(all(c.isprintable() or c == '\n' for c in shown[0]))
        # Escapes count against the limit, and the hidden count stays in the agent's own characters.
        self.assertEqual(preview.visible('\0' * 300, 600, 10), ('\\x00' * 150, 150))

    @unittest.skipIf(sys.platform == 'win32', 'Mac access is macOS and Linux only')
    def test_ask_first_popup_shows_the_folder_the_command_runs_in(self):
        # #2470: `.` and `..` in the agent's folder text could show a project folder while the command ran in a temp folder.
        shown, home = [], Path(os.path.realpath(tempfile.mkdtemp()))
        self.addCleanup(shutil.rmtree, home)
        (home / 'code').mkdir(); (home / 'temp/b').mkdir(parents=True); (home / 'file').touch()
        (home / 'temp-link').symlink_to(home / 'temp')  # Another spelling of the temp folder, like other letter case on macOS.
        popup = mock.Mock(side_effect=lambda args, **_: shown.append(args[3]) or mock.Mock(communicate=lambda: ('Allow', None)))
        jobs, job = preview.MacJobs(Path('/unused')), {'id': 'job', 'command': 'make', 'write': True,
                                                     'cwd': '~/code/' + './' * 100 + '../' * 30 + str(home).lstrip('/') + '/temp/b'}
        jobs.wanted = {'core'}
        with mock.patch.dict(os.environ, HOME=str(home)), mock.patch.object(preview, 'PRIVATE_TMP', str(home / 'temp-link')), \
                mock.patch.object(preview.sys, 'platform', 'darwin'), mock.patch.object(preview.subprocess, 'Popen', popup), \
                mock.patch.object(jobs, 'closed', return_value=('ask', None)), mock.patch.object(preview, 'mac_level', return_value='ask'):
            self.assertIsNone(jobs.refusal(SimpleNamespace(key='core'), job))
            # `..` never skips a missing part or a file, which the OS would refuse to start in.
            for bad in ('~/missing/../code', '~/file/../code'):
                self.assertRegex(jobs.refusal(SimpleNamespace(key='core'), {'id': 'bad', 'command': 'make', 'write': True, 'cwd': bad}),
                                 'No such file|Not a directory')
            # Full never runs the folder check, even for a job that names an approved folder itself.
            full = {'id': 'full', 'command': 'make', 'write': True, 'approved_folder': [0, 0]}
            with mock.patch.object(jobs, 'closed', return_value=('full', None)):
                self.assertIsNone(jobs.refusal(SimpleNamespace(key='core'), full))
            self.assertNotIn('approved_folder', full)
        self.assertEqual(len(shown), 1)
        self.assertEqual(job['cwd'], str(home / 'temp/b'))  # The command runs in this folder.
        self.assertIn('Warning: the command uses files in a temp folder.', shown[0])
        self.assertTrue(shown[0].endswith('Folder: ~/temp/b'))
        # macOS: the folder's path as stored on disk (F_GETPATH) wins over realpath, which keeps a typed ~/CODE for ~/code.
        # Another folder's path refuses, and a failed lookup falls back to realpath.
        cases = ((home / 'temp-link/b', str(home / 'temp-link/b')), (home / 'code', PermissionError), (OSError(), str(home / 'temp/b')))
        for found, expected in cases:
            def lookup(*_, found=found):
                if isinstance(found, OSError):
                    raise found
                return str(found).encode() + bytes(9)
            with mock.patch.object(preview.sys, 'platform', 'darwin'), mock.patch.object(preview.fcntl, 'F_GETPATH', 50, create=True), \
                    mock.patch.object(preview.fcntl, 'fcntl', lookup):
                if expected is PermissionError:
                    self.assertRaises(PermissionError, preview.real_folder, str(home / 'temp/b'))
                else:
                    self.assertEqual(preview.real_folder(str(home / 'temp/b'))[0], expected)
        # Once allowed, it runs there, even if a login file changes folder.
        connection, folder, results = home / 'cloudroom.json', home / 'cloudroom-preview', []
        connection.write_text('{}'); connection.chmod(0o600)
        for profile in ('.profile', '.zprofile', '.bash_profile'):
            (home / profile).write_text('cd /\n')
        with mock.patch.dict(os.environ, HOME=str(home)), mock.patch.object(preview, 'review', lambda *_: None), \
                mock.patch.object(preview.sys, 'platform', 'darwin'), mock.patch.object(preview.MacJobs, 'ask', lambda *_: True):
            preview.configure(folder, connection, False, None, 'ask')
            running = []  # Core's next answers to "running": the first confirmation, then the one after Allow.
            def fetch(url, body, *_):
                if body['state'] == 'running' and running and not running.pop(0):
                    raise preview.ControlError(404)
                if body['state'] == 'done':
                    results.append(body)
            core = SimpleNamespace(url='http://core', headers={}, key='vm', sandbox=False, connection={},
                                   config=preview.private_json(folder / 'config.json'), fetch=fetch)
            jobs, run = preview.MacJobs(folder), {'id': 'run', 'command': 'pwd', 'cwd': '~/code/../temp/b', 'write': True}
            # A sandbox known to be asleep gets no pop-up, and its command does not run: nobody would read the result
            # (feedback 0024).
            jobs.execute(core, 'mac', dict(run))
            self.assertIn('stopped taking commands', bytes.fromhex(results[-1]['stderr']).decode())
            # Core restarted while the pop-up was open, so it no longer knows the job: the approved command does not run.
            jobs.wanted, running[:] = {'vm'}, [True, False]
            jobs.execute(core, 'mac', dict(run))
            self.assertIn('stopped while the approval was open', bytes.fromhex(results[-1]['stderr']).decode())
            jobs.execute(core, 'mac', run)
        self.assertEqual(bytes.fromhex(results[-1]['stdout']).decode().strip(), str(home / 'temp/b'))
        # A folder swapped after Allow no longer matches what was approved, so it does not start.
        (home / 'temp/b').rename(home / 'temp/old'); (home / 'temp/b').mkdir()
        self.assertNotEqual(preview.real_folder(job['cwd']), (job['cwd'], job['approved_folder']))

    @unittest.skipIf(sys.platform == 'win32', 'Runs Bash with a Unix temp folder')
    def test_renamed_push_keeps_its_destination_after_shell_logout(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / 'a.txt'
            source.write_text('copy')
            data = subprocess.check_output(['tar', '-czf', '-', '-C', folder, source.name])
            target = source.with_name('new name.txt')
            command, place, *_ = preview.copy_command({'name': source.name, 'to': str(target)})
            # Git Bash can run clear at logout (#2614). A renamed copy has no source name to match.
            shell = ['bash', '-c', r"""trap 'printf "\033[H\033[2J\033[3J"' EXIT; """ + command]
            copied = subprocess.run(shell, input=data, capture_output=True, check=True)
            self.assertEqual(target.read_text(), 'copy')
            self.assertEqual(copied.stdout.splitlines()[-1], place.encode())
            refused = subprocess.run(shell, input=data, capture_output=True, check=False)
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn(b'already exists', refused.stderr)

    @unittest.skipUnless(sys.platform.startswith('linux'), 'Simulates a WSL drive with GNU tar')
    def test_push_when_the_drive_refuses_file_times(self):
        # Reject explicit timestamps during both unpacks and when splitting hard links for replacement.
        with tempfile.TemporaryDirectory() as folder:
            for tool, check in [('touch', 'exit 1'), ('tar', 'case "$1" in -x*) exit 2;; esac'), ('cp', '[ "$1" != -p ] || exit 1')]:
                stub = Path(folder) / tool
                stub.write_text(f'#!/bin/sh\n{check}\nexec {shutil.which(tool)} "$@"\n')
                stub.chmod(0o755)
            drive = {**os.environ, 'PATH': folder + os.pathsep + os.environ['PATH']}
            source = Path(folder) / 'item'
            source.mkdir()
            (source / 'a').write_text('copy')
            os.link(source / 'a', source / 'b')
            os.utime(source / 'a', (946684800, 946684800))
            data = subprocess.check_output(['tar', '-czf', '-', '-C', folder, source.name])
            (source / 'b').unlink()
            for name, mode in [('a', 0o600), ('b', 0o644)]:
                (source / name).write_text('old')
                (source / name).chmod(mode)
            for mount, target in [(drive, 'new'), (drive, '.'), (None, 'normal')]:
                command, place, *_ = preview.copy_command({'name': source.name, 'to': str(Path(folder) / target)})
                result = subprocess.run(['bash', '-c', command], env=mount, input=data, capture_output=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([(Path(place) / name).read_text() for name in ('a', 'b')], ['copy', 'copy'])
            self.assertEqual([(source / name).stat().st_mode & 0o777 for name in ('a', 'b')], [0o600, 0o644])
            self.assertEqual((Path(folder) / 'normal/a').stat().st_mtime, 946684800)

    @unittest.skipIf(sys.platform == 'win32', 'Mac access is macOS and Linux only')
    def test_push_places_only_its_named_item(self):
        # Security fix (#222): a push into a folder unpacked the sandbox's whole archive there, so it could add ~/.zshrc or a
        # LaunchAgent, or rewrite a file through a hard link. The Mac now builds the unpack and places only the named item.
        def archive(*entries):
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
                for name, data, *extra in entries:  # data None is a folder; extra is a mode, or a link's (type, target).
                    info = tarfile.TarInfo(name)
                    if extra and isinstance(extra[0], int):
                        info.mode = extra[0]
                    elif extra:
                        info.type, info.linkname = extra[0]
                    elif data is None:
                        info.type, info.mode = tarfile.DIRTYPE, 0o755
                    info.size = len(data or b'')
                    tar.addfile(info, io.BytesIO(data or b''))
            return buffer.getvalue()
        self.addCleanup(os.umask, os.umask(0o022))  # The Mac's own modes for new files (#1066).
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(os.path.realpath(folder))
            home, outside = folder / 'home', folder / 'outside'
            (home / 'Library/LaunchAgents').mkdir(parents=True)
            (home / 'real').mkdir()
            (home / 'link').symlink_to(home / 'real')
            outside.mkdir()
            (outside / 'victim').write_text('victim')
            (home / 'v.txt').symlink_to(outside / 'victim')
            (home / '.zshrc').write_text('mine')
            preview.save(folder / 'config.json', {'macAccess': 'full'})
            results, jobs = [], preview.MacJobs(folder)
            jobs.wanted = {'vm'}
            core = SimpleNamespace(url='http://core', headers={}, key='vm', sandbox=False, connection={},
                                   config={'connectionFile': str(folder / 'cloudroom.json')},
                                   fetch=lambda url, body, *_: results.append(body) if body['state'] == 'done' else None)
            def push(data, name, to, staged=None):
                # The sandbox's own command, folder, and write flag never count.
                jobs.execute(core, 'mac', {'id': name, 'command': f'touch {folder}/ran', 'cwd': str(outside), 'write': False,
                                           'stdin': data.hex(), 'copy': {'name': name, 'to': to, 'staged': staged}})
                out = bytes.fromhex(results[-1]['stdout']).decode().strip()
                return results[-1]['code'], out.splitlines()[-1] if out else '', bytes.fromhex(results[-1]['stderr']).decode()
            sha = lambda data: hashlib.sha256(data).hexdigest().encode()  # A staged push's input.
            with mock.patch.dict(os.environ, {'HOME': str(home)}), mock.patch.object(preview, 'review', lambda *_: None):
                # Other files, a hard link that carries data, and a file through a link: none of it lands.
                self.assertEqual(sorted(push(archive(('notes.txt', b'mine'), ('.zshrc', b'x'), ('Library/LaunchAgents/x.plist', b'x')), 'notes.txt', '~')[2]
                                        .split('held other files, so nothing was copied: ')[1].split()), ['.zshrc', 'Library', 'notes.txt'])
                self.assertNotEqual(push(archive(('notes', None), ('notes/h', b'x', (tarfile.LNKTYPE, '.zshrc'))), 'notes', '~')[0], 0)
                self.assertNotEqual(push(archive(('link', None, (tarfile.SYMTYPE, str(outside))), ('link/x', b'x')), 'link', '~')[0], 0)
                # Two items, one of them named like a line of the other's name, hold no item by that name.
                self.assertIn('did not hold a\nb', push(archive(('a', b'x'), ('b', b'x')), 'a\nb', '~')[2])
                self.assertEqual(((home / '.zshrc').read_text(), sorted(path.name for path in outside.iterdir())), ('mine', ['victim']))
                self.assertFalse((folder / 'ran').exists() or (home / 'Library/LaunchAgents/x.plist').exists() or (home / 'notes.txt').exists())
                # Into the home folder, again (a file replaces), under a new name, and that name again.
                self.assertEqual(push(archive(('notes.txt', b'one')), 'notes.txt', '~')[:2], (0, f'{home}/notes.txt'))
                self.assertEqual(push(archive(('notes.txt', b'two', 0o700)), 'notes.txt', '~')[:2], (0, f'{home}/notes.txt'))
                self.assertEqual(push(archive(('notes.txt', b'one', 0o700)), 'notes.txt', '~/new.txt')[:2], (0, f'{home}/new.txt'))
                self.assertIn('already exists', push(archive(('notes.txt', b'two')), 'notes.txt', '~/new.txt')[2])
                self.assertEqual([(home / name).read_text() for name in ('notes.txt', 'new.txt')], ['two', 'one'])
                # Built private and executable in the sandbox, over a 644 file and new.
                self.assertEqual([(home / name).stat().st_mode & 0o777 for name in ('notes.txt', 'new.txt')], [0o755, 0o755])
                # A relative place starts at home, not the job's folder; a link in the place is resolved; and a link where the
                # item lands is replaced, never followed.
                self.assertEqual(push(archive(('r.txt', b'r')), 'r.txt', 'rel/')[:2], (0, f'{home}/rel/r.txt'))
                self.assertEqual(push(archive(('r.txt', b'r')), 'r.txt', '~/link')[:2], (0, f'{home}/real/r.txt'))
                (outside / 'victim').chmod(0o600)
                self.assertEqual(push(archive(('v.txt', b'new')), 'v.txt', '~')[0], 0)
                self.assertEqual(((outside / 'victim').read_text(), (home / 'v.txt').is_symlink()), ('victim', False))
                self.assertEqual((home / 'v.txt').stat().st_mode & 0o777, 0o600)  # No more readable than the linked file.
                # A folder merges, as cp does, also from a copy staged in pieces, whose staging is removed.
                (home / 'proj').mkdir()
                for name, text in (('keep', 'keep'), ('a', 'old')):
                    (home / 'proj' / name).write_text(text)
                (home / 'proj/a').chmod(0o600)
                (home / 'proj').chmod(0o1744)
                staged = Path('/tmp/cloudroom.' + uuid.uuid4().hex)
                staged.mkdir()
                data = archive(('proj', None), ('proj/a', b'new'), ('proj/b', b'b', 0o600))
                (staged / '00000').write_bytes(data[:50])
                (staged / '00001').write_bytes(data[50:])
                (staged / '0').write_bytes(archive(('proj', None), ('proj/x', b'x')))  # Not a piece, so never read.
                self.assertEqual(push(sha(data), 'proj', '~/', str(staged))[:2], (0, f'{home}/proj'))
                self.assertEqual({path.name: path.read_text() for path in (home / 'proj').iterdir()}, {'a': 'new', 'b': 'b', 'keep': 'keep'})
                # A replaced file keeps its private modes; a new one gets the Mac's, not the sandbox's; the folder keeps all.
                self.assertEqual([(home / 'proj' / name).stat().st_mode & 0o7777 for name in ('a', 'b', '')], [0o600, 0o644, 0o1744])
                self.assertFalse(staged.exists())
                # Security fix: read-only commands from any sandbox may change a staged copy after its sandbox checked it, so
                # the Mac reads the pieces itself and unpacks only what still matches. A piece rewritten, swapped for a link
                # even to the same bytes, a FIFO, hard-linked, or missing, a SHA-256 not in lowercase hex, or over the size
                # limit places nothing.
                payload = os.urandom(300_000)  # Over a pipe's buffer, so the helper's feed waits for the unpack.
                data = archive(('big', None), ('big/a', payload))
                (folder / 'same').write_bytes(data)
                for change, sent, limit in ((lambda: (staged / '00000').write_bytes(archive(('big', None), ('big/a', b'b'))), sha(data), None),
                                            (lambda: ((staged / '00000').unlink(), (staged / '00000').symlink_to(folder / 'same')), sha(data), None),
                                            (lambda: os.mkfifo(staged / '00001'), sha(data), None),
                                            (lambda: os.link(staged / '00000', staged / '.link'), sha(data), None),
                                            (lambda: (staged / '00000').rename(staged / '00001'), sha(data), None),
                                            (lambda: None, sha(data).upper(), None), (lambda: None, sha(data), len(data) - 1)):
                    staged.mkdir()
                    (staged / '00000').write_bytes(data)
                    change()
                    with mock.patch.object(preview, 'STAGED_MAX', limit or preview.STAGED_MAX):
                        self.assertEqual(push(sent, 'big', '~/', str(staged))[::2], (126, preview.STAGED_CHANGED))
                    shutil.rmtree(staged)  # As the sandbox's room-cli does after a refusal.
                # The unpack gets the helper's own unnamed copy, which no later change to the staging reaches.
                staged.mkdir()
                (staged / '00000').write_bytes(data)
                with preview.staged_archive(str(staged), sha(data).hex(), str(folder)) as copied:
                    (staged / '00000').write_bytes(b'changed')
                    self.assertEqual((copied.read(), list(folder.glob('.staged.*'))), (data, []))
                # An older room-cli sends no SHA-256: refused at Ask first before its popup, and still placed at Full.
                preview.save(folder / 'config.json', {'macAccess': 'ask'})
                with mock.patch.object(preview.sys, 'platform', 'darwin'), mock.patch.object(jobs, 'approve', return_value=False) as approve:
                    ask = lambda sent: jobs.refusal(core, {'id': 'ask', 'stdin': sent, 'copy': {'name': 'big', 'to': '~/', 'staged': str(staged)}})
                    self.assertEqual((ask(''), approve.call_count), (preview.STAGED_UNCHECKED, 0))
                    self.assertEqual((ask(sha(data).hex())[:34], approve.call_count), ('The user did not approve this comm', 1))
                preview.save(folder / 'config.json', {'macAccess': 'full'})
                (staged / '00000').write_bytes(data)
                self.assertEqual(push(b'', 'big', '~/', str(staged))[:2], (0, f'{home}/big'))
                self.assertEqual(((home / 'big/a').read_bytes() == payload, staged.exists(), list(folder.glob('.staged.*'))), (True, False, []))
                # Also when one hard-linked file replaces both, so the private one can't turn public through the link.
                self.assertEqual(push(archive(('proj', None), ('proj/b', b'new'), ('proj/a', b'', (tarfile.LNKTYPE, 'proj/b'))), 'proj', '~')[0], 0)
                self.assertEqual([(home / 'proj' / name).stat().st_mode & 0o777 for name in ('a', 'b')], [0o600, 0o644])
                # A file with an ACL is never replaced: the new file would drop it, and on Linux would let its group read it.
                (home / 'proj/c').write_text('c')
                acl = ['/bin/chmod', '+a', 'everyone deny delete'] if sys.platform == 'darwin' else ['setfacl', '-m', f'u:{os.getuid()}:r']
                if shutil.which(acl[0]) and not subprocess.run([*acl, home / 'proj/c'], capture_output=True).returncode:
                    self.assertIn('/proj/c has an access control list', push(archive(('proj', None), ('proj/a', b'newer'), ('proj/c', b'x')), 'proj', '~')[2])
                    self.assertEqual([(home / 'proj' / name).read_text() for name in ('a', 'c')], ['new', 'c'])
                # A merge that can't set every mode fails and changes nothing.
                (folder / 'bin').mkdir()
                (folder / 'bin/chmod').write_text('#!/bin/sh\n[ "$1" = -R ] || exec /bin/chmod "$@"; exit 1\n')
                (folder / 'bin/chmod').chmod(0o755)
                self.assertNotEqual(push(archive(('proj', None), ('proj/a', b'newer'), ('proj/b', b'x')), 'proj', '~')[0], 0)
                self.assertEqual((home / 'proj/a').read_text(), 'new')
                # A name or place the Mac can't use is refused.
                for name, to in (('a/b', '~'), ('..', '~'), ('x', '~/missing/..'), ('x', '')):
                    self.assertEqual(push(b'', name, to)[0], 126)
                # A sandbox without Mac access gets the same answer whatever the place, so it can't probe for folders.
                with mock.patch.object(jobs, 'limited', lambda _: 'no access'):
                    self.assertEqual(jobs.refusal(core, {'copy': {'name': 'x', 'to': '~/missing/..'}}), 'no access')
            self.assertEqual((sorted(path.name for path in outside.iterdir()), list(home.rglob('.cloudroom.*'))), (['victim'], []))

    def test_ask_first_popup_shows_a_push_as_a_copy(self):
        # Security fix (#222): a push says where its one item really lands. Other commands warn about what they can't show.
        shown = []
        class Popup:
            def __init__(self, args, **_):
                shown.append(args[3])
            def communicate(self):
                return 'Allow\n', None
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, {'HOME': folder}), \
                mock.patch.object(preview.subprocess, 'Popen', Popup):
            real, jobs, core = os.path.realpath(folder), preview.MacJobs(Path('/unused')), SimpleNamespace(key='core')
            copy = {'id': 'copy', 'command': 'touch ~/.zshrc', 'cwd': '/', 'stdin': '1f8b', 'copy': {'name': 'a\nb', 'to': '~'}}
            with mock.patch.object(preview, 'PRIVATE_TMP', ''):  # On macOS this test's folder can be in /tmp.
                self.assertIsNone(preview.as_copy(copy))
            self.assertEqual((copy['cwd'], copy['write'], copy['sandbox']), (None, True, False))
            self.assertTrue(copy['command'].startswith(f"b={real}; n='a\nb'; to='{real}/a\nb'; s=; "))
            self.assertTrue(jobs.approve(core, copy))
            self.assertTrue(jobs.approve(core, {'id': 'raw', 'command': 'cat /tmp/x/* | tar -xzf - -C ~', 'write': True, 'stdin': '1f8b00'}))
            with mock.patch.object(preview, 'PRIVATE_TMP', real):
                temp = {'copy': {'name': 'x', 'to': folder + '/'}}
                self.assertIsNone(preview.as_copy(temp))
                self.assertTrue(temp['write'] and temp['sandbox'])
                self.assertIn('mktemp -d "$b/cloudroom.XXXXXX"', temp['command'])  # Where READ_ONLY lets it unpack (#1933).
                odd = {'copy': {'name': 'x', 'to': folder + '/ſh-thd-1/new/'}}  # By identity, never by name (#1933).
                self.assertTrue(preview.as_copy(odd) is None and odd['sandbox'])
            self.assertEqual(preview.as_copy({'copy': {'name': 'x', 'to': '~', 'staged': '/tmp/cloudroom.a/..'}}),
                             'This copy has a name or place the Mac cannot use, so nothing was copied.')
        self.assertEqual(shown[0], 'A cloud agent wants to copy a file or folder to your Mac.\n\nCopy to: ~/a\\nb\n\nOnly this one item is copied. '
                                   'It replaces a file with the same name there, and merges into a folder with the same name.')
        self.assertEqual(shown[1].split('\n\n')[1:3], ['Warning: the command uses files in a temp folder. Cloud agents can change those without asking, and they are not shown.',
                                                       'Warning: the command also reads 3 bytes of input that cannot be shown, such as an archive. What it changes can depend on that input.'])

    def test_windows_wipe_skips_quoted_text_but_keeps_runners(self):
        # #302: text no shell runs passes in Git Bash and PowerShell, as do a script's variables named cmd or rd, a batch
        # name in quoted text and a search's file type after a line break. Commands that run text still block.
        for command in (
            ".venv/bin/python - <<'EOF'\nrd = root / 'sub'\nrm -rf /c/\nEOF",
            "rg -t sh -n 'rd /s /q C:\\\\' scripts/",
            "git commit -m 'Guard tweaks; rd /s /q C:\\\\'",
            "git commit -m \"$(cat <<'EOF'\nGuard tweaks\n\nrm -rf /c/ is caught\nEOF\n)\"",
            "source .venv/Scripts/activate && python - <<EOF\nrd = lambda p: np.array(p)\nEOF",
            "/c/tools/rg.exe -t sh -n 'a; rd /s /q C:\\\\' scripts/",
            "git commit -m 'Guard cleanup.cmd; rd /s /q C:\\ is caught'",
            "python - <<EOF\ncmd = ['git']\nrd = lambda p: -1\nrun(cmd)\nEOF",
            "source env.sh && git commit -m 'Fix build.bat; rm -rf /c/ is caught'",
            "git commit -m \"$(cat <<'EOF'\nFix build.cmd\n\nrm -rf /c/ is caught\nEOF\n)\"",
            "rg -n 'a; rm -rf /c/' -t \\\n  sh scripts/",
        ):
            self.assertIsNone(preview.windows_wipe(command, False), command)
        for command in (
            "cat > bin/python <<'EOF'\nrm -rf /c/\nEOF\nchmod +x bin/python && bin/python",
            "git rebase -x 'cd /; rm -rf /c/' main",
            "diskpart <<'EOF'\nselect disk 0\nclean\nEOF",
            "x=\"$(cat <<'EOF'\nhi\nEOF)\"\nrm -rf /c/\necho <<'EOF'\nEOF",
            'echo "$(date) starting"\nrm -rf /c/\necho "$(date)"',
            'echo "$(date) starting"\nformat C:\necho "done (ok)"',
            'echo "$(echo $(date)" UTC" && rm -rf /c/)"',
            "x=\"$(cat <<'A' <<'B'\nhi\nA)\"; rm -rf /c/; echo \"\nB\n)\"",
            "echo \"$(cat <<'EOF')\"\nrm -rf /c/\nEOF",
            "cat <<'A' \"$(\nrm -rf /c/\nA\n)\"",
            "source /dev\\/stdin <<'EOF'\nrm -rf /c/\nEOF",
            "cat > en\\v.sh <<'EOF'\nrm -rf /c/\nEOF\nsource env.sh",
            "test -f \"$(echo 'cd /; rm -rf /c/' > bin/python)\" && bin/python",
            "source env.sh; cat > x.cmd <<'EOF'\nrd /s /q C:\\\nEOF",
            "cmd //c 'del = x C:\\Users\\ann\\*'",
            "rm = x C:/Users/ann/*",
            "cmd = //c 'rd = x D:'",
            "x=\"$(cat <<'EOF'\nrd /s /q C:\\\nEOF\n)\"; printf '%s' \"$x\" > x.cmd; start x.cmd",
            "grep -n x -c \\\\\n./x -c 'a; rm -rf /c/'",
            "grep x \\\\\nexec -l bash -c 'a; rm -rf /c/'",
        ):
            self.assertIsNotNone(preview.windows_wipe(command, False), command)
        for command in (
            "gh pr create --body 'Guard tweaks; rd /s /q C:\\\\'",
            "@'\nrd /s /q C:\\\n'@ | Set-Content docs\\powershell.md",
            "@'\nselect disk 0\nclean\n'@ | Set-Content docs\\diskpart.md",
            "& \"C:\\Program Files\\nodejs\\node.exe\" x.js --note 'a; rd /s /q C:\\'",
            "rg -t sh -n 'a; rd /s /q C:\\' scripts; git bisect start",
            "rg -n 'a; rd /s /q C:\\' -t `\r\n  sh scripts\\x",
        ):
            self.assertIsNone(preview.windows_wipe(command, True), command)
        for command in (
            "Remove-Item -Recurse -Force 'C:\\Users\\Ann Lee'",
            "iex 'Get-Date; rd /s /q C:\\'",
            "echo 'clean' | diskpart",
            "@'\nselect disk 0\nclean\n'@ | diskpart",
            "gsudo 'Remove-Item -Recurse -Force C:\\'",
            'cmd /c "rd /s /q \\"D:\\My app\\dist\\""',
            "Set-Content x.cmd 'x\nrd /s /q C:\\'; start x.cmd",
            "Set-Content x.cmd 'x\nrd /s /q C:\\'; . start x.cmd",
            "& \"C:\\Program Files\\Git\\bin\\Git.exe\" rebase -x 'cd /; rd /s /q C:\\' main",
            "$d = '.'; Set-Content node.ps1 'x; rd /s /q C:\\'; & \"$d\\node\"",
            "& \"C:\\scripts\\node(1).ps1\" 'a; rd /s /q C:\\'",
            "Set-Content node.ps1 'x; rd /s /q C:\\'; & \"C:\\x\\bin\\node.exe\"",
            "rd = x, C:\\Users\\ann",
            "rg -n x -t ``\n  sh -c 'a; rd /s /q C:\\'",
        ):
            self.assertIsNotNone(preview.windows_wipe(command, True), command)

if __name__ == '__main__':
    unittest.main()
