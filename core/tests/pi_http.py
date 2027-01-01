"""Shared Rust HTTP lifecycle with mixed Codex/Pi protocol fixtures and no database."""
import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import unittest

import core_fixture
from core_e2e import Service, until, next_event

class MixedHarnessTests(unittest.TestCase):
    tearDown, start = core_fixture.ReplayTests.tearDown, core_fixture.ReplayTests.start

    def setUp(self):
        core_fixture.ReplayTests.setUp(self)
        home = self.root / 'pi-home'
        home.mkdir()
        self.env.update(CLOUDROOM_PI_HOME=str(home), CLOUDROOM_PI_BINARY=str(Path(__file__).with_name('pi_fixture.py').resolve()), CLOUDROOM_PI_MODEL='fixture', CLOUDROOM_PI_PROVIDER='fixture')
        sequence = 0
        for kind in ['codex','pi']:
            native = kind+'-native'
            directory = Path(self.env['CLOUDROOM_'+kind.upper()+'_HOME'])/'sessions'
            directory.mkdir()
            path = directory/(native+'.jsonl')
            path.write_text(json.dumps({'type':'session','version':3,'id':native,'cwd':str(self.repo.resolve())})+'\n' if kind=='pi' else '{"fixture":"seed"}\n')
            records = [('receipt',{'request_id':kind,'command':'start','input':{'harness':'pi'} if kind=='pi' else {},'state':'completed'}),('native_identity',{'id':native,'path':str(path)}),('state',{'state':'idle'})]
            for name,data in records:
                sequence += 1
                (self.state/f'{sequence:020}.record').write_text(json.dumps({'sequence':sequence,'session_id':'cr_'+kind,'kind':name,'data':data}))
        self.start()
        for kind in ['codex','pi']:
            until(lambda:self.service.session('cr_'+kind)['state']=='idle','ready '+kind,10)

    def send(self,kind,key,text):
        return self.service.request('POST',f'/v1/sessions/cr_{kind}/prompts',{'request_id':key,'text':text},202)

    def settled(self,kind,key,state='completed'):
        until(lambda:self.service.session('cr_'+kind)['receipts'][key]['state']==state,'settled '+key,10)

    def test_slow_native_startup_keeps_identity_and_queued_work(self):
        self.send('pi','before-slow-restart','hello'); self.settled('pi','before-slow-restart')
        native = self.service.session('cr_pi')['native_id']
        self.service.stop()
        # 2s RPC and 8s startup deadlines: this startup outlasts an ordinary RPC but not startup.
        self.env.update(CLOUDROOM_TEST_RPC_TIMEOUT_MS='2000')
        (self.repo/'startup-delay').write_text('4')
        self.start()
        self.send('pi','during-startup','hello')
        until(lambda:self.service.session('cr_pi')['receipts']['during-startup']['state']=='completed','slow startup continuation',20)
        session = self.service.session('cr_pi')
        self.assertEqual(session['native_id'],native)
        self.assertEqual(session['queue'],[])
        users = [json.loads(line)['message']['content'] for line in Path(session['native_path']).read_text().splitlines() if json.loads(line).get('message',{}).get('role')=='user']
        self.assertEqual(users,['hello','hello'])
        # Codex resumes on its own after the restart; it must settle, unaffected by Pi's slow startup.
        until(lambda:self.service.session('cr_codex')['state']=='idle','codex idle after restart',20)

    def test_startup_timeout_preserves_queue_until_explicit_retry(self):
        self.send('pi','original','hello'); self.settled('pi','original')
        native = self.service.session('cr_pi')['native_id']
        self.env.update(CLOUDROOM_TEST_RPC_TIMEOUT_MS='2000')  # 8s startup deadline.
        self.service.stop(); (self.repo/'startup-delay').write_text('121'); self.start()
        self.send('pi','waiting','hello')
        until(lambda:self.service.session('cr_pi').get('startup_error')=='startup_timeout','classified startup timeout',30)
        self.assertEqual(self.service.session('cr_pi')['queue'],['waiting'])
        self.service.stop(); (self.repo/'startup-delay').unlink(); self.start()
        failed = self.service.session('cr_pi')
        self.assertEqual(failed['state'],'process_lost')
        self.assertEqual(failed['queue'],['waiting'])
        self.assertEqual(failed['receipts']['waiting']['state'],'accepted')
        self.service.request('POST','/v1/sessions/cr_pi/resume',{'request_id':'explicit-retry'},202)
        self.settled('pi','waiting'); self.settled('pi','explicit-retry')
        self.service.request('POST','/v1/sessions/cr_pi/resume',{'request_id':'explicit-retry'},202)
        self.assertEqual(self.service.session('cr_pi')['native_id'],native)
        users = [json.loads(line)['message']['content'] for line in Path(self.service.session('cr_pi')['native_path']).read_text().splitlines() if json.loads(line).get('message',{}).get('role')=='user']
        self.assertEqual(users,['hello','hello'])

    def test_restart_keeps_stop_pause_until_the_new_message_is_first(self):
        # #844 review: Stop, an older queued message, a timed-out restart; the user's new message must run first.
        self.env.update(CLOUDROOM_TEST_RPC_TIMEOUT_MS='2000')  # 8s startup deadline.
        self.service.request('POST','/v1/sessions/cr_pi/stop',{'request_id':'stop'},202)
        self.service.stop(); (self.repo/'startup-delay').write_text('121'); self.start()
        self.send('pi','older','older message')
        until(lambda:self.service.session('cr_pi').get('startup_error')=='startup_timeout','classified startup timeout',30)
        self.service.stop(); (self.repo/'startup-delay').unlink(); self.start()
        self.service.request('POST','/v1/sessions/cr_pi/resume',{'request_id':'restart','keep_paused':True},202)
        self.settled('pi','restart')
        self.assertTrue(self.service.session('cr_pi')['queue_paused'])
        self.send('pi','newer','newer message')
        self.service.request('POST','/v1/sessions/cr_pi/reorder',{'request_id':'jump','order':['newer']},202)
        self.service.request('POST','/v1/sessions/cr_pi/resume',{'request_id':'release'},202)
        self.settled('pi','older')
        users = [json.loads(line)['message']['content'] for line in Path(self.service.session('cr_pi')['native_path']).read_text().splitlines() if json.loads(line).get('message',{}).get('role')=='user']
        self.assertEqual(users,['newer message','older message'])

    def test_same_api_queue_interrupt_replay_and_restart(self):
        for kind in ['codex','pi']:
            self.assertEqual(self.service.request('POST','/v1/sessions',{'request_id':kind,'harness':kind},202)['session_id'],'cr_'+kind)
            self.service.request('POST','/v1/sessions',{'request_id':kind,'harness':'pi' if kind=='codex' else 'codex'},409)
            self.send(kind,'active','hold')
        until(lambda:(self.repo/'pi-native.ticks').exists() and (self.repo/'codex-native.ticks').exists(),'both tools active',8)
        for kind in ['codex','pi']:
            for key in ['queued-a','queued-b']:
                self.send(kind,key,'hello')
            self.send(kind,'queued-a','hello')
            self.service.request('POST',f'/v1/sessions/cr_{kind}/prompts',{'request_id':'queued-a','text':'different'},409)
            self.assertEqual(self.service.session('cr_'+kind)['queue'],['queued-a','queued-b'])
        before=(self.repo/'codex-native.ticks').read_text()
        self.service.request('POST','/v1/sessions/cr_pi/interrupt',{'request_id':'stop','target_request_id':'active'},202)
        self.settled('pi','active','interrupted');self.settled('pi','queued-b')
        time.sleep(.2)
        self.assertNotEqual((self.repo/'codex-native.ticks').read_text(),before)
        self.service.request('POST','/v1/sessions/cr_codex/interrupt',{'request_id':'stop','target_request_id':'active'},202)
        self.settled('codex','active','interrupted');self.settled('codex','queued-b')
        for kind in ['codex','pi']:
            records=self.service.records('cr_'+kind)
            order=[r['data']['request_id'] for r in records if r['kind']=='state' and r['data'].get('state')=='starting_turn']
            self.assertEqual(order,['active','queued-a','queued-b'])
            connection,response=self.service.stream('cr_'+kind,records[-2]['sequence'])
            try:self.assertEqual(next_event(response),records[-1])
            finally:response.close();connection.close()
        self.service.stop();self.start()
        for kind in ['codex','pi']:
            until(lambda:self.service.session('cr_'+kind)['state']=='idle','resume '+kind,10)
            self.assertEqual(self.service.session('cr_'+kind)['native_id'],kind+'-native')
            self.send(kind,'after-restart','hello');self.settled(kind,'after-restart')
        dashboard=self.service.request('GET','/v1/dashboard')
        self.assertEqual({s['harness'] for s in dashboard['sessions']},{'codex','pi'})

    def test_pi_images_cannot_read_outside_workspace_and_rejection_releases_queue(self):
        import base64
        secret = self.root / 'service-secret'
        secret.write_bytes(b'SYNTHETIC_SERVICE_SECRET_NOT_AN_IMAGE')
        linked = self.repo / 'linked.png'; linked.symlink_to(secret)
        import os
        fifo = self.repo / 'fifo.png'; os.mkfifo(fifo)
        large = self.repo / 'large.png'
        with large.open('wb') as output: output.truncate(10 * 1024 * 1024 + 1)
        frame = self.repo / 'frame.png'
        with frame.open('wb') as output: output.truncate(6 * 1024 * 1024)
        for key, fields in [
            ('direct', {'attachments':[{'kind':'image','path':str(secret)}]}),
            ('linked', {'content':[{'type':'localImage','path':str(linked)}]}),
            ('missing', {'attachments':[{'kind':'image','path':str(self.repo/'missing.png')}]}),
            ('fifo', {'attachments':[{'kind':'image','path':str(fifo)}]}),
            ('large', {'attachments':[{'kind':'image','path':str(large)}]}),
            ('frame', {'attachments':[{'kind':'image','path':str(frame)}] * 2}),
        ]:
            self.service.request('POST','/v1/sessions/cr_pi/prompts',{'request_id':key,'text':'inspect',**fields},202)
            until(lambda:self.service.session('cr_pi')['receipts'][key]['state'] in ['failed','completed'],key,10)
            records = json.dumps(self.service.records('cr_pi'))
            self.assertNotIn(base64.b64encode(secret.read_bytes()).decode(), records, 'protected bytes reached Pi/history')
            self.settled('pi',key,'failed')
            self.send('pi','after-'+key,'hello'); self.settled('pi','after-'+key)
        image = self.repo / 'allowed.png'; image.write_bytes(b'\x89PNG\r\n\x1a\nfixture')
        second = self.repo / 'second.png'; second.write_bytes(b'\x89PNG\r\n\x1a\nsecond fixture')
        self.service.request('POST','/v1/sessions/cr_pi/prompts',{
            'request_id':'allowed','text':'inspect','attachments':[{'kind':'image','path':str(p)} for p in [image,second]]},202)
        self.settled('pi','allowed')
        for path in [image,second]:
            self.assertIn(base64.b64encode(path.read_bytes()).decode(),json.dumps(self.service.records('cr_pi')))

    def test_pi_thinking_selection_survives_restart_and_preserves_request_identity(self):
        self.service.stop()
        path = self.state / '00000000000000000004.record'
        record = json.loads(path.read_text())
        self.assertEqual(record['data']['request_id'], 'pi')
        record['data']['input']['reasoning'] = 'high'
        path.write_text(json.dumps(record))
        (self.state / 'snapshot.json').unlink()  # Core trusts its snapshot over edited old records.
        self.start()
        until(lambda:self.service.session('cr_pi')['state']=='idle','Pi with selected thinking',10)
        self.assertEqual(self.service.session('cr_pi')['reasoning'], 'high')
        self.service.request('POST','/v1/sessions',{'request_id':'pi','harness':'pi','reasoning':'high'},202)
        self.service.request('POST','/v1/sessions',{'request_id':'pi','harness':'pi','reasoning':'medium'},409)
        frames=[json.loads(r['native']) for r in self.service.records('cr_pi') if r.get('native') and r['kind']!='native_record']
        self.assertTrue(any(f.get('command')=='get_state' and f.get('data',{}).get('thinkingLevel')=='high' for f in frames))
        self.send('pi','thinking-check','hello');self.settled('pi','thinking-check')
        self.service.stop();self.start()
        until(lambda:self.service.session('cr_pi')['state']=='idle','Pi thinking after restart',10)
        self.assertEqual(self.service.session('cr_pi')['reasoning'], 'high')

    def test_interrupt_clears_pi_internal_continuations_not_cloudroom_queue(self):
        self.send('pi','active','hold-native-queue')
        until(lambda:(self.repo/'pi-native.ticks').exists(),'native tool with internal queue',5)
        self.send('pi','next-user-request','hello')
        self.service.request('POST','/v1/sessions/cr_pi/interrupt',{'request_id':'stop','target_request_id':'active'},202)
        self.settled('pi','active','interrupted')
        self.settled('pi','next-user-request')
        self.assertFalse((self.repo/'unwanted-native-continuation').exists())

    def test_pi_session_pipe_cannot_block_startup_or_other_sessions(self):
        import os
        native_path = Path(self.service.session('cr_pi')['native_path'])
        self.service.stop()
        native_path.unlink(); os.mkfifo(native_path)
        # Bound startup even before signal handlers exist; the old code hangs in open().
        self.service = Service(self.env, self.root/'pipe.log')
        try:
            self.service.start()
            self.assertEqual(self.service.session('cr_pi')['state'],'process_lost')
            until(lambda:self.service.session('cr_codex')['state']=='idle','Codex remains usable',10)
            self.send('codex','after-pipe','hello'); self.settled('codex','after-pipe')
        except BaseException:
            self.service.stop(crash=True)
            raise

    def test_missing_pi_file_keeps_history_and_other_harness_available(self):
        native_path = Path(self.service.session('cr_pi')['native_path'])
        self.service.stop()
        native_path.unlink()
        self.start()
        self.assertEqual(self.service.session('cr_pi')['state'], 'process_lost')
        self.assertTrue(self.service.records('cr_pi'))
        self.assertFalse(native_path.exists())
        until(lambda:self.service.session('cr_codex')['state']=='idle','Codex survives unrelated native loss',10)
        self.send('codex','unaffected','hello');self.settled('codex','unaffected')

    def test_compaction_settles_before_queued_work_and_reports_failure(self):
        for outcome in ['completed', 'failed', 'interrupted', 'legacy', 'reject']:
            with self.subTest(codex=outcome):
                (self.repo/'compact-mode').write_text(outcome)
                for name in ['compact-ready', 'release-compact']: (self.repo/name).unlink(missing_ok=True)
                request = 'compact-'+outcome
                self.service.request('POST','/v1/sessions/cr_codex/compact',{'request_id':request},202)
                if outcome not in ['legacy', 'reject']:
                    until(lambda:(self.repo/'compact-ready').exists(),'compaction started',5)
                    self.send('codex','after-'+outcome,'hello')
                    time.sleep(.1)
                    pending = self.service.session('cr_codex')
                    self.assertTrue(pending['compacting'])
                    self.assertEqual(pending['state'],'running')
                    self.assertEqual(pending['receipts']['after-'+outcome]['state'],'accepted')
                    for action in ['stop','resume']:
                        self.service.request('POST','/v1/sessions/cr_codex/'+action,{'request_id':action+'-'+outcome},202)
                    self.assertEqual(self.service.session('cr_codex')['receipts']['after-'+outcome]['state'],'accepted')
                    self.assertEqual(self.service.session('cr_codex')['state'],'running')
                    (self.repo/'release-compact').touch()
                else:
                    self.send('codex','after-'+outcome,'hello')
                self.settled('codex',request,{'legacy':'completed','reject':'failed'}.get(outcome,outcome))
                self.settled('codex','after-'+outcome)
                session = self.service.session('cr_codex')
                self.assertFalse(session['compacting'])
                self.assertEqual(session['queue'],[])
                dispatches = (self.repo/'codex-native.requests').read_text().splitlines()
                self.assertEqual(dispatches.count('after-'+outcome),1)
        for failure in [False, True]:
            if failure: (self.repo/'compact-error').touch()
            request = 'pi-compact-'+str(failure)
            self.service.request('POST','/v1/sessions/cr_pi/compact',{'request_id':request},202)
            self.send('pi','after-'+request,'hello')
            self.settled('pi',request,'failed' if failure else 'completed')
            self.settled('pi','after-'+request)
            self.assertFalse(self.service.session('cr_pi')['compacting'])
            if failure: self.assertIn('error',self.service.session('cr_pi')['receipts'][request])

    def test_pi_no_run_input_retry_compaction_and_close(self):
        for text in ['handled','dialog','retry','failure','reject']:
            self.send('pi',text,text)
            self.settled('pi',text,'failed' if text in ['failure','reject'] else 'completed')
        self.assertEqual(self.service.session('cr_pi')['receipts']['reject'].get('error'),
                         'Pi rejected the prompt command: rejected before acceptance')
        self.send('pi','hold','hold')
        until(lambda:(self.repo/'pi-native.ticks').exists(),'tool before close',5)
        self.send('pi','must-not-run','hello')
        self.service.request('POST','/v1/sessions/cr_pi/close',{'request_id':'close'},202)
        until(lambda:self.service.session('cr_pi')['state']=='closed','closed',7)
        self.settled('pi','must-not-run','failed')
        before=(self.repo/'pi-native.ticks').read_text();time.sleep(.2)
        self.assertEqual((self.repo/'pi-native.ticks').read_text(),before)
        self.service.stop();self.start()
        self.assertEqual(self.service.session('cr_pi')['state'],'closed')

    def prompt(self, kind, key, text, reasoning=None, status=202):
        body = {'request_id': key, 'text': text}
        if reasoning is not None:
            body['reasoning'] = reasoning
        return self.service.request('POST', f'/v1/sessions/cr_{kind}/prompts', body, status)

    def test_follow_up_reasoning_keeps_the_same_session(self):
        self.service.stop()
        for sequence in (1, 4):
            path = self.state / f'{sequence:020}.record'
            record = json.loads(path.read_text())
            record['data']['input']['reasoning'] = 'high'
            path.write_text(json.dumps(record))
        (self.state / 'snapshot.json').unlink()  # Core trusts its snapshot over edited old records.
        self.start()
        for kind in ['codex', 'pi']:
            until(lambda kind=kind: self.service.session('cr_'+kind)['state'] == 'idle' and self.service.session('cr_'+kind)['reasoning'] == 'high', 'launch '+kind, 10)
        before = {kind: (self.service.session('cr_'+kind)['session_id'], self.service.session('cr_'+kind)['native_id']) for kind in ['codex', 'pi']}
        self.prompt('codex', 'bad', 'no', 'bad-level', 409)
        self.prompt('codex', 'busy', 'hold', 'max')
        until(lambda: (self.repo / 'codex-native.ticks').exists(), 'codex hold', 8)
        self.prompt('codex', 'queued-low', 'one', 'low')
        self.prompt('codex', 'queued-xhigh', 'two', 'xhigh')
        self.prompt('codex', 'queued-low', 'one', 'low')
        self.prompt('codex', 'queued-low', 'one', 'high', 409)
        codex = self.service.session('cr_codex')
        self.assertEqual(codex['queue'], ['queued-low', 'queued-xhigh'])
        self.assertEqual(codex['receipts']['busy']['input']['reasoning'], 'max')
        self.assertEqual(codex['receipts']['queued-low']['input']['reasoning'], 'low')
        self.assertEqual(codex['receipts']['queued-xhigh']['input']['reasoning'], 'xhigh')
        self.assertEqual(codex['reasoning'], 'high')
        self.service.request('POST', '/v1/sessions/cr_codex/interrupt', {'request_id': 'stop-codex', 'target_request_id': 'busy'}, 202)
        self.settled('codex', 'busy', 'interrupted')
        self.settled('codex', 'queued-xhigh')
        self.prompt('codex', 'plain', 'later')
        self.settled('codex', 'plain')
        efforts = [json.loads(line).get('reasoning') for line in (Path(self.env['CLOUDROOM_CODEX_HOME']) / 'sessions' / 'codex-native.jsonl').read_text().splitlines() if '"turn"' in line]
        self.assertEqual(efforts, ['max', 'low', 'xhigh', 'high'])
        self.prompt('pi', 'busy', 'hold', 'medium')
        until(lambda: (self.repo / 'pi-native.ticks').exists(), 'pi hold', 8)
        self.prompt('pi', 'queued-high', 'one', 'high')
        self.prompt('pi', 'unsupported', 'no', 'minimal')
        self.prompt('pi', 'queued-high', 'one', 'medium', 409)
        pi = self.service.session('cr_pi')
        self.assertEqual(pi['queue'], ['queued-high', 'unsupported'])
        self.assertEqual(pi['receipts']['busy']['input']['reasoning'], 'medium')
        self.assertEqual(pi['reasoning'], 'high')
        self.service.request('POST', '/v1/sessions/cr_pi/interrupt', {'request_id': 'stop-pi', 'target_request_id': 'busy'}, 202)
        self.settled('pi', 'busy', 'interrupted')
        self.settled('pi', 'unsupported', 'failed')
        self.assertIn('thinking level', self.service.session('cr_pi')['receipts']['unsupported'].get('error', ''))
        self.prompt('pi', 'plain', 'later')
        self.settled('pi', 'plain')
        levels = [level for record in self.service.records('cr_pi') if record.get('native') if (level := json.loads(record['native']).get('data', {}).get('thinkingLevel'))]
        self.assertIn('medium', levels)
        self.assertEqual(levels[-1], 'high')
        for kind in ['codex', 'pi']:
            session = self.service.session('cr_'+kind)
            self.assertEqual((session['session_id'], session['native_id']), before[kind])
            self.assertEqual(session['reasoning'], 'high')
            self.assertEqual(session['state'], 'idle')

    def test_pi_child_reports_output_limit_and_can_continue(self):
        body = {'request_id': 'kid', 'parent_session': 'cr_codex', 'harness': 'pi', 'prompt': 'output-limit'}
        child = self.service.request('POST', '/v1/sessions', body, 202)['session_id']
        notice = f'notice_{child}_task_kid'
        until(lambda: notice in self.service.session('cr_codex')['receipts'], 'parent notice', 10)
        failed = self.service.session(child)['receipts']['task_kid']
        self.assertEqual(failed['state'], 'failed')
        self.assertIn('output token limit', failed.get('error') or '')
        self.assertIn(failed['error'], self.service.session('cr_codex')['receipts'][notice]['input']['text'])

        self.service.request('POST', f'/v1/sessions/{child}/prompts', {'request_id': 'again', 'text': 'continue'}, 202)
        until(lambda: self.service.session(child)['receipts']['again']['state'] == 'completed', 'continued', 10)
        self.assertIsNone(self.service.session(child)['receipts']['again'].get('error'))

    def test_pi_child_is_core_owned_and_replayed_without_a_gui(self):
        self.send('pi', 'parent', 'child')
        self.settled('pi', 'parent')
        reply = json.loads((self.repo / 'child-result').read_text())
        child = self.service.session(reply['session_id'])
        self.assertEqual(child['parent_session'], 'cr_pi')
        self.assertEqual(child['receipts']['task_fixture-child']['state'], 'completed')
        self.assertEqual(child['receipts']['child_fixture-child']['provider'], 'fixture')
        records = self.service.records(reply['session_id'])
        self.assertTrue(any(r['kind'] == 'harness' for r in records))
        self.assertTrue(any(r['kind'] == 'native_event' for r in records))
        links = [r['data'] for r in self.service.records('cr_pi') if r['kind'] == 'child']
        self.assertEqual([r['state'] for r in links], ['started', 'completed'])
        self.assertEqual(links[-1]['result']['result'], 'done')
        self.service.stop(); self.start()
        until(lambda: self.service.session(reply['session_id'])['state'] == 'idle', 'child resume', 10)
        self.assertEqual(self.service.session(reply['session_id'])['parent_session'], 'cr_pi')
        self.assertEqual([r['data'] for r in self.service.records('cr_pi') if r['kind'] == 'child'], links)

    def test_codex_child_uses_the_requested_unlisted_model(self):
        body = {'request_id': 'unlisted', 'parent_session': 'cr_pi', 'harness': 'codex', 'model': 'new-model', 'reasoning': 'medium', 'prompt': 'hi'}
        reply = self.service.request('POST', '/v1/sessions', body, 202)
        self.assertEqual(reply['receipt']['model'], 'new-model')

    def test_pi_rewind_uses_user_checkpoint_and_restores_usage(self):
        self.send('pi', 'original', 'hello'); self.settled('pi', 'original')
        until(lambda: any(r['kind'] == 'checkpoint' for r in self.service.records('cr_pi')), 'user checkpoint', 5)
        checkpoint = next(r['data']['id'] for r in self.service.records('cr_pi') if r['kind'] == 'checkpoint')
        original_path = Path(self.service.session('cr_pi')['native_path'])
        entry = next(json.loads(line) for line in original_path.read_text().splitlines() if json.loads(line).get('id') == checkpoint)
        self.assertEqual(entry['message']['role'], 'user')
        body = {'request_id':'rewind','before':checkpoint,'replacement':{'request_id':'corrected','text':'hello'}}
        self.service.request('POST','/v1/sessions/cr_pi/rewind',body,202)
        until(lambda: self.service.session('cr_pi')['receipts'].get('corrected',{}).get('state') == 'completed', 'corrected Pi turn', 10)
        session = self.service.session('cr_pi')
        self.assertNotEqual(Path(session['native_path']), original_path)
        users = [json.loads(line)['message']['content'] for line in Path(session['native_path']).read_text().splitlines() if json.loads(line).get('message',{}).get('role') == 'user']
        self.assertEqual(users, ['hello'])
        until(lambda: any(r['kind'] == 'usage' and r['data'].get('contextUsage',{}).get('tokens') == 128 for r in self.service.records('cr_pi')), 'native usage', 5)
        self.service.stop(); self.start()
        until(lambda: self.service.session('cr_pi')['state'] == 'idle', 'rewind resume', 10)
        self.assertEqual(self.service.session('cr_pi')['native_id'], session['native_id'])
        self.service.request('POST','/v1/sessions/cr_pi/rewind',body,202)
        self.assertEqual(self.service.session('cr_pi')['receipts']['corrected']['state'], 'completed')

    def test_omitted_pi_message_restores_the_launch_default(self):
        until(lambda: self.service.session('cr_pi')['reasoning'] == 'medium', 'captured Pi default', 10)
        self.prompt('pi', 'override', 'hello', 'high')
        self.settled('pi', 'override')
        self.prompt('pi', 'restore', 'again')
        self.settled('pi', 'restore')
        self.assertEqual(self.service.session('cr_pi')['reasoning'], 'medium')
        self.assertEqual(self.service.session('cr_pi')['native_id'], 'pi-native')
        levels = [level for record in self.service.records('cr_pi') if record.get('native') if (level := json.loads(record['native']).get('data', {}).get('thinkingLevel'))]
        self.assertIn('high', levels)
        self.assertEqual(levels[-1], 'medium')

    def test_fresh_pi_start_keeps_the_captured_default(self):
        # A completed seed never finishes its start receipt. Start a real session instead.
        self.service.stop()
        from fake_api import FakeApi
        api = FakeApi(self.env['CLOUDROOM_TOKEN'], 'cloudroom-pi-default')
        try:
            self.env.pop('CLOUDROOM_LOCAL_HISTORY', None)
            self.env.update(api.env())
            self.service = Service(self.env, self.root / 'fresh.log')
            self.service.start()
            sid = self.service.request('POST', '/v1/sessions', {'request_id': 'fresh', 'harness': 'pi'}, 202)['session_id']
            until(lambda: self.service.session(sid)['state'] == 'idle' and self.service.session(sid).get('reasoning') == 'medium', 'fresh default captured', 15)
            started = self.service.session(sid)
            self.assertEqual(started['receipts']['fresh']['state'], 'completed')
            self.assertNotIn('reasoning', started['receipts']['fresh']['input'])
            native = started['native_id']
            self.service.request('POST', f'/v1/sessions/{sid}/prompts', {'request_id': 'up', 'text': 'hello', 'reasoning': 'high'}, 202)
            until(lambda: self.service.session(sid)['receipts']['up']['state'] == 'completed', 'override done', 10)
            self.service.request('POST', f'/v1/sessions/{sid}/prompts', {'request_id': 'back', 'text': 'again'}, 202)
            until(lambda: self.service.session(sid)['receipts']['back']['state'] == 'completed', 'restored', 10)
            session = self.service.session(sid)
            self.assertEqual(session['reasoning'], 'medium')
            self.assertEqual(session['native_id'], native)
            levels = [level for record in self.service.records(sid) if record.get('native') if (level := json.loads(record['native']).get('data', {}).get('thinkingLevel'))]
            self.assertIn('high', levels)
            self.assertEqual(levels[-1], 'medium')
        finally:
            if self.service and self.service.process:
                self.service.stop()
            api.close()

    def previews(self):
        """A hosted sandbox's Core with previews set up. Returns the devices paired with it."""
        self.service.stop()
        previews = self.state/'previews'; previews.mkdir(mode=0o700)
        (previews/'setup.json').touch(0o600)  # Core refuses a group-writable one.
        (previews/'setup.json').write_text(json.dumps({'socket':str(self.root/'p.sock'),'agent_uid':os.getuid(),'tunnel':True}))
        self.env.update(CLOUDROOM_INSTANCE='room-fixture'); self.start()
        until(lambda:self.service.session('cr_pi')['state']=='idle','ready pi',10)
        registry = previews/'registry.json'
        return lambda: registry.exists() and list(json.loads(registry.read_text())['devices'])

    def computer(self, device, name, system):
        arguments = ['http://'+self.service.address,self.env['CLOUDROOM_TOKEN'],str(self.root/name),device,name,system]
        return subprocess.Popen([sys.executable,__file__,'computer',*arguments],env={'PATH':self.env['PATH'],'HOME':str(self.root),'WHO':name})

    def ran(self, key):
        until(lambda:self.service.session('cr_pi')['receipts'][key]['state']=='completed','ran '+key,30)
        return json.loads(json.loads(Path(self.service.session('cr_pi')['native_path']).read_text().splitlines()[-1])['message']['content'][0]['text'])

    def test_child_without_computer_access_skips_the_picker(self):
        from workspaces import WorkspaceTests
        api = WorkspaceTests.api(self)
        def run(key):
            # Two older helpers checked in without standby streams.
            for device in ['a'*32, 'b'*32]:
                self.service.request('GET',f'/v1/mac/jobs?device={device}',None,403)
            connection,_ = self.service.stream('cr_pi',headers={'x-cloudroom-computer-pick':'1'})
            self.addCleanup(connection.close)
            self.send('pi',key,f"run computer {self.root/'mac.sock'}")
            def card():
                return next((r['data'] for r in self.service.records('cr_pi') if r['kind']=='computer_pick'),None)
            until(lambda:card() or self.service.session('cr_pi')['receipts'][key]['state']=='completed','picker or refusal',10)
            return card()

        api.allow_mac = False
        self.previews()
        self.assertIsNone(run('sub_denied'))
        self.assertIn('no access to the user',self.ran('sub_denied')['error'])

        # A fresh Core with --secrets none --allow-mac still asks.
        self.service.stop()
        api.allow_mac = True
        self.start()
        card = run('sub_allowed')
        self.assertEqual(card['state'],'open')
        self.service.request('POST',f"/v1/sessions/cr_pi/computer/{card['id']}",{},202)
        self.settled('pi','sub_allowed')

    def test_switching_computers_answers_the_open_card(self):
        # Two computers run the real helper; the agent itself calls Core (pi_fixture.py).
        paired = self.previews()
        mac, helpers, connection = 'a'*32, [], None
        try:
            for device,name,system in [(mac,'MacBook Pro','macos'),('b'*32,'Windows PC','windows')]:
                helpers.append(self.computer(device,name,system))
                until(lambda:paired()==[mac],'the first computer paired',20)
            # An open chat of an app that can show the card; the user types on the first computer.
            connection,_ = self.service.stream('cr_pi',headers={'x-cloudroom-computer-pick':'1'})
            prompt = {'request_id':'switch','text':f"switch computer {self.root/'mac.sock'}"}
            self.service.request('POST','/v1/sessions/cr_pi/prompts',prompt,202,headers={'x-cloudroom-mac-device':mac,'x-cloudroom-mac-name':b'MacBook Pro'.hex()})
            answers = self.ran('switch')
        finally:
            for helper in helpers: helper.kill(); helper.wait()
            if connection: connection.close()
        records = [(r['kind'],r['data']) for r in self.service.records('cr_pi')]
        card,closed = [data for kind,data in records if kind=='computer_pick']
        self.assertEqual({(c['name'],c['os']) for c in card['computers']},{('MacBook Pro','macos'),('Windows PC','windows')})
        self.assertIn('pick which computer',answers['line'])
        self.assertEqual((card['state'],closed['state'],closed['id']),('open','closed',card['id']))
        self.assertEqual((answers['switch']['mac'],answers['switch']['connected']),('Windows PC',True))
        self.assertEqual(bytes.fromhex(answers['job']['stdout']),b'Windows PC')
        self.assertEqual([data for kind,data in records if kind=='computer_switched'],[{'text':'Switched to Windows PC'}])
        self.assertEqual(paired(),[mac])  # Previews stay on the computer the user is on.
        self.assertEqual(json.loads((self.state/'previews'/'pinned.json').read_text())['name'],'Windows PC')  # The thread may wait for it.

    def test_a_fresh_core_waits_for_the_users_computer(self):
        # #3578: the Windows PC's helper found the new sandbox first; the user types on the MacBook, whose helper is late.
        paired = self.previews()
        mac, pc, connection = 'a'*32, 'b'*32, None
        # Both found it at once: the MacBook's was turned away before the PC paired, so it never connected.
        self.service.request('GET',f'/v1/mac/jobs?device={mac}&os=macos&standby=true',None,403)
        helpers = [self.computer(pc,'Windows PC','windows')]
        def run(key, access, problem=None, verb='run'):
            self.service.request('POST','/v1/mac/helper',{'access':access,'problem':problem,'device':mac},202)
            prompt = {'request_id':key,'text':f"{verb} computer {self.root/'mac.sock'}"}
            self.service.request('POST','/v1/sessions/cr_pi/prompts',prompt,202,headers={'x-cloudroom-mac-device':mac})
            return lambda: bytes.fromhex(self.ran(key)['stdout'])
        try:
            until(lambda:paired()==[pc],'the Windows PC paired',20)
            connection,_ = self.service.stream('cr_pi',headers={'x-cloudroom-computer-pick':'1'})
            # Mac access off, or on but unable to connect, on the MacBook: nothing to wait for.
            for key,access,problem in [('off','off',None),('problem','full','proxy refused')]:
                began = time.monotonic(); self.assertEqual(run(key,access,problem)(),b'Windows PC')
                self.assertLess(time.monotonic()-began,10)
            ran = run('on','full'); time.sleep(1)
            helpers.append(self.computer(mac,'MacBook Pro','macos'))
            opened = lambda: next((r['data'] for r in self.service.records('cr_pi') if r['kind']=='computer_pick' and r['data']['state']=='open'),None)
            card = until(opened,'the card',30)
            self.assertEqual({c['name'] for c in card['computers']},{'MacBook Pro','Windows PC'})
            self.service.request('POST',f"/v1/sessions/cr_pi/computer/{card['id']}",{'computer':mac[:12],'remember':True},202)
            self.assertEqual(ran(),b'MacBook Pro')
            # A woken sandbox (same address), the MacBook away and nothing remembered: a switch while it waits ends it.
            helpers[1].kill(); helpers[1].wait(); connection.close()
            self.env['CLOUDROOM_LISTEN'] = self.service.address; self.service.stop()
            (self.state/'previews'/'pinned.json').unlink(); self.start()
            until(lambda:self.service.session('cr_pi')['state']=='idle','ready pi',10)
            connection,_ = self.service.stream('cr_pi',headers={'x-cloudroom-computer-pick':'1'})
            self.assertEqual(run('moved','full',verb='moved')(),b'Windows PC')
        finally:
            for helper in helpers: helper.kill(); helper.wait()
            if connection: connection.close()

    def test_a_preview_tunnel_rides_in_websocket_frames_behind_a_relay(self):
        # #3896: the relay in front of a user's VPS carries only WebSocket messages and answers the handshake itself. With
        # Sec-WebSocket-Key the tunnel's bytes ride in frames, and Core's refusal is a close with 4000 + its status.
        self.previews()
        device = 'c' * 32
        self.service.request('POST', '/v1/previews/device', {'device': device, 'public_key': 'ssh-ed25519 ' + 'A' * 68})
        app = socket.create_server(('127.0.0.1', 0)); port = app.getsockname()[1]
        generation = self.service.request('POST', '/v1/previews', {'port': port})['generation']
        def tunnel():
            key = base64.b64encode(os.urandom(16)).decode()
            mac = socket.create_connection(tuple(self.service.address.rsplit(':', 1)), timeout=10)
            mac.sendall(f"GET /v1/previews/{port}/tunnel?device={device} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
                        f"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\nAuthorization: Bearer {self.env['CLOUDROOM_TOKEN']}\r\n\r\n".encode())
            head = b''
            while b'\r\n\r\n' not in head: head += mac.recv(1)
            accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
            self.assertIn(f'sec-websocket-accept: {accept}\r\n', head.decode())
            return mac
        def message(mac):
            first, size = mac.recv(1)[0], mac.recv(1)[0]
            data = b''
            while len(data) < size: data += mac.recv(size - len(data))
            return first & 15, data
        mac, mask = tunnel(), os.urandom(4)
        mac.sendall(bytes([0x82, 0x84]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(b'ping')))
        while (served := app.accept()[0]).recv(4) != b'ping': served.close()  # Registration's own check came first.
        served.sendall(b'pong'); self.assertEqual(message(mac), (2, b'pong'))
        served.close(); self.assertEqual(message(mac), (8, (1000).to_bytes(2, 'big')))
        mac.close(); app.close()
        with tunnel() as mac:
            self.assertEqual(message(mac)[1][:2], (4409).to_bytes(2, 'big'))  # Nothing listens on the port.
        # The stage a tunnel stopped at reaches the agent; anything but a short plain line is refused.
        report = {'device': device, 'port': port, 'generation': generation, 'local_port': None}
        self.service.request('POST', '/v1/previews/report', {**report, 'error': 'Tunnel unavailable: the tunnel request got HTTP 502'})
        self.assertEqual(self.service.request('GET', f'/v1/previews/{port}')['message'], 'Tunnel unavailable: the tunnel request got HTTP 502')
        self.service.request('POST', '/v1/previews/report', {**report, 'error': 'Tunnel unavailable: \x1b[31m'}, 409)

def computer(url, token, folder, device, name, system):
    """The real helper as one computer with a made-up name: full access, no website."""
    from preview_client import preview
    preview.computer_name, preview.MAC_OS = lambda: name, system
    preview.review, preview.dark_wake = lambda *_: None, lambda: False
    core = preview.Core.__new__(preview.Core)
    core.url, core.key, core.sandbox, core.thread, core.connection = url, url, True, None, {}
    core.headers = {'Authorization': 'Bearer '+token, 'X-Cloudroom-Token': token}
    folder = Path(folder); folder.mkdir()
    core.config = {'connectionFile': str(folder/'connection.json')}
    jobs = preview.MacJobs(folder)
    jobs.enabled, jobs.limited, jobs.wanted = lambda: {'macAccess':'full'}, lambda _: '', {core.key}
    jobs.follow(core, device, device*2)

if __name__=='__main__': computer(*sys.argv[2:]) if sys.argv[1:2]==['computer'] else unittest.main()
