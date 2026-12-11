import datetime as dt
import importlib.util
import pathlib
import unittest
from unittest.mock import patch

path = pathlib.Path(__file__).with_name('audit_remediation_worker.py')
spec = importlib.util.spec_from_file_location('audit_worker_tested', path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
REPO = 'Jonathan-Harris1975/AIMS'


class AuditWorkerTests(unittest.TestCase):
    def test_storage_credentials_trim_copy_paste_whitespace_before_signing(self):
        from unittest.mock import MagicMock
        response=MagicMock()
        response.__enter__.return_value=response
        response.read.return_value=b'{}'
        response.headers.get.return_value='etag'
        with patch.dict(worker.os.environ,{'R2_ACCESS_KEY_ID':' test-access\n','R2_SECRET_ACCESS_KEY':'test-secret\n'}):
            with patch.object(worker.urllib.request,'urlopen',return_value=response) as opened:
                worker.s3('GET','audits','qa-suite/reports/test.json')
                authorization=opened.call_args.args[0].get_header('Authorization')
                self.assertNotIn('\n',authorization)
                self.assertIn('Credential=test-access/',authorization)

    def test_non_audit_pr_never_reads_secrets(self):
        with patch.object(worker, 's3', side_effect=AssertionError('unneeded storage read')):
            self.assertTrue(worker.audit_scope_admission({'head': {'ref': 'fix/ordinary'}}))

    def test_an_active_other_writer_blocks_atomic_claim(self):
        with patch.object(worker, 's3', return_value=({'status': 'active', 'kind': 'audit', 'fingerprint': 'other'}, 'etag')):
            self.assertFalse(worker.acquire_writer(REPO, 'new', 'audit'))

    def test_claim_cannot_overwrite_a_new_owner_after_release(self):
        old = {'status':'active','kind':'pr','fingerprint':'old'}
        new = {'status':'active','kind':'audit','fingerprint':'racing-owner'}
        with patch.object(worker,'s3',side_effect=[(old,'old-etag'),(new,'new-etag')]) as storage:
            with patch.object(worker,'release_verified',return_value=True):
                self.assertFalse(worker.acquire_writer(REPO,'requester','audit'))
                self.assertEqual(storage.call_count,2)

    def test_linked_kilo_child_reuses_its_source_writer(self):
        lease = {'status':'active','kind':'pr','fingerprint':'pr:7','sourcePr':7,'sourceSha':'a'*40}
        child = {'number':8,'user':{'login':'kilo-code-bot[bot]'},'head':{'ref':'kilo/fix','sha':'b'*40,
            'repo':{'full_name':REPO}},'body':f'Repairs https://github.com/{REPO}/pull/7.'}
        with patch.dict(worker.os.environ,{'KILO_REPAIR_PR_LOGIN':'kilo-code-bot[bot]'}):
            with patch.object(worker,'s3',return_value=(lease,'etag')):
                with patch.object(worker,'gh',return_value={'behind_by':0,'status':'ahead'}):
                    self.assertTrue(worker.guard_pr_repair(REPO,child))
                child['body']=f'Repairs https://github.com/{REPO}/pull/70'
                with patch.object(worker,'acquire_writer',return_value=False),patch.object(worker,'gh') as github:
                    self.assertFalse(worker.guard_pr_repair(REPO,child))
                    github.assert_not_called()

    def test_create_once_collision_does_not_acquire_writer(self):
        with patch.object(worker, 's3', side_effect=[(None, None), (False, None)]) as storage:
            self.assertFalse(worker.acquire_writer(REPO, 'new', 'audit'))
            self.assertEqual(storage.call_args.kwargs['condition'], {'if-none-match': '*'})

    def test_reuse_requires_same_fingerprint(self):
        lease = {'status': 'active', 'kind': 'audit', 'fingerprint': 'same'}
        with patch.object(worker, 's3', return_value=(lease, 'etag')) as storage:
            self.assertTrue(worker.acquire_writer(REPO, 'same', 'audit'))
            self.assertEqual(storage.call_count, 1)

    def test_audit_pr_requires_owned_scope_and_regression_test(self):
        pr = {'number': 7, 'head': {'ref': 'fix/rams-audit-'+'a'*24}, 'base': {'repo': {'full_name': REPO}}}
        lease = {'status': 'active', 'kind': 'audit', 'branch': pr['head']['ref'], 'planKey': 'plan'}
        plan = {'tasks': [{'affectedPaths': ['services/example.js']}], 'regressionTestPath': 'test/regression.test.js'}
        with patch.object(worker, 's3', return_value=(lease, 'etag')), patch.object(worker, 'read_plan', return_value=plan):
            with patch.object(worker, 'gh', return_value=[{'filename': 'services/example.js'}]):
                self.assertFalse(worker.audit_scope_admission(pr))
            with patch.object(worker, 'gh', return_value=[{'filename':'services/example.js'}, {'filename':'test/regression.test.js'}]):
                self.assertTrue(worker.audit_scope_admission(pr))
            with patch.object(worker, 'gh', return_value=[{'filename':'unrelated.js'}, {'filename':'test/regression.test.js'}]):
                self.assertFalse(worker.audit_scope_admission(pr))

    def test_ci_repair_cannot_compete_with_active_audit(self):
        lease = {'status':'active', 'kind':'audit', 'branch':'fix/rams-audit-owner'}
        with patch.object(worker, 's3', return_value=(lease, 'etag')):
            self.assertFalse(worker.guard_pr_repair(REPO, {'number':7, 'head':{'ref':'fix/other'}}))
            self.assertTrue(worker.guard_pr_repair(REPO, {'number':8, 'head':{'ref':'fix/rams-audit-owner'}}))

    def test_release_requires_verified_receipt_for_exact_owner(self):
        lease={'kind':'audit','fingerprint':'a'*64,'planKey':'qa-suite/reports/remediation/content/run/groups/'+'a'*64+'.json'}
        with patch.object(worker, 's3', return_value=({'schemaVersion':'audit-remediation-verification/v1','repository':REPO,
            'batchId':'b'*64,'mergeSha':'c'*40}, 'etag')) as storage:
            self.assertFalse(worker.release_verified_audit(REPO,lease,'lease-etag'))
            self.assertEqual(storage.call_count,1)

    def test_duplicate_event_cannot_overwrite_uncertain_provider_handoff(self):
        with patch.object(worker, 'read_plan', return_value={}), patch.object(worker, 's3', return_value=({'workflowRun':'earlier'},'etag')) as storage:
            worker.dispatch('qa-suite/reports/remediation/content/run/groups/'+'a'*64+'.json',REPO)
            self.assertEqual(storage.call_count,1)
            self.assertEqual(storage.call_args.args[0],'GET')

    def test_missing_provider_config_never_claims_or_reserves_a_writer(self):
        import hashlib
        plan={'auditJsonKey':'source','auditDigest':hashlib.sha256(worker.encoded({})).hexdigest(),
              'baseBranch':'main','sourceSha':'a'*40,'batchId':'b'*64,'branch':'fix/rams-audit-'+'b'*24,
              'regressionTestPath':'test/repair.test.js','tasks':[]}
        import sys
        sys.path.insert(0,str(path.parent))
        with patch.dict(worker.os.environ,{'KILO_REPAIR_TRIGGER_URL':''}):
            with patch.object(worker,'read_plan',return_value=plan),patch.object(worker,'gh',return_value={'sha':'a'*40}):
                with patch.object(worker,'s3',side_effect=[(None,None),({},None),(None,None)]) as storage:
                    with patch.object(worker,'acquire_writer',side_effect=AssertionError('must not claim')):
                        self.assertRaisesRegex(RuntimeError,'trigger required',worker.dispatch,'plan.json',REPO)
                    self.assertEqual(storage.call_args.args[3]['status'],'configuration_pending')

    def test_protected_paths_cannot_be_audit_scope(self):
        for path in ['../x','/etc/passwd','.github/workflows/ci.yml','package-lock.json','a\\b']:
            self.assertTrue(worker.protected(path))
        self.assertFalse(worker.protected('services/rss/prompt.js'))


class RetiredWriterTests(unittest.TestCase):
    def setUp(self):
        self.lease = {'repository': REPO, 'kind': 'pr', 'status': 'active', 'fingerprint': 'pr:204',
                      'sourcePr': 204, 'branch': 'renovate/python-3.x'}
        self.closed = {'number': 204, 'merged': False, 'state': 'closed',
                       'closed_at': (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=3)).isoformat(),
                       'head': {'ref': self.lease['branch'], 'sha': 'a' * 40, 'repo': {'full_name': REPO}}}
        self.opened = {'number': 218, 'state': 'open', 'head': {'ref': 'renovate/soupsieve-4.x'}}

    def test_closed_old_pr_releases_without_claiming_or_forging_deployment(self):
        with (patch.object(worker, 'gh', side_effect=[self.closed, {'total_count': 0}, [self.opened], self.closed]),
              patch.object(worker, 's3', return_value=({}, 'new')) as store):
            self.assertTrue(worker.release_verified_pr(REPO, self.lease, 'old'))
        args, kwargs = store.call_args
        self.assertEqual(args[0], 'PUT')
        self.assertEqual(args[3]['status'], 'released')
        self.assertEqual(args[3]['releaseReason'], 'verified-closed-unmerged')
        self.assertNotIn('mergeSha', args[3])
        self.assertEqual(kwargs['condition'], {'if-match': 'old'})

    def test_open_branch_legacy_child_incomplete_list_or_reopen_refuse_release(self):
        for opened, source in (
            ([dict(self.opened, head={'ref': self.lease['branch']})], self.closed),
            ([dict(self.opened, user={'login': 'kilo-code-bot[bot]'}, body=f'Fixes https://github.com/{REPO}/pull/204.')], self.closed),
            ([self.opened] * 100, self.closed),
            ([self.opened], dict(self.closed, state='open')),
        ):
            with (patch.object(worker, 'gh', side_effect=[opened, source]),
                  patch.object(worker, 's3') as store):
                self.assertFalse(worker.release_abandoned_pr(REPO, self.lease, 'old', self.closed))
                store.assert_not_called()

    def test_recent_closure_and_compare_and_swap_conflict_remain_blocked(self):
        recent = dict(self.closed, closed_at=dt.datetime.now(dt.timezone.utc).isoformat())
        with patch.object(worker, 'gh') as read, patch.object(worker, 's3') as store:
            self.assertFalse(worker.release_abandoned_pr(REPO, self.lease, 'old', recent))
            read.assert_not_called()
            store.assert_not_called()
        with (patch.object(worker, 'gh', side_effect=[[self.opened], self.closed]),
              patch.object(worker, 's3', return_value=(False, 'other'))):
            self.assertFalse(worker.release_abandoned_pr(REPO, self.lease, 'old', self.closed))


class MergedWriterTests(unittest.TestCase):
    def setUp(self):
        self.head, self.merge, self.current = 'a' * 40, 'b' * 40, 'c' * 40
        self.source = {'number': 605, 'state': 'closed', 'merged': True,
                       'head': {'sha': self.head}, 'merge_commit_sha': self.merge}
        self.lease = {'repository': REPO, 'kind': 'pr', 'status': 'active', 'fingerprint': 'pr:605', 'sourcePr': 605}
        self.graph = {'status': 'ahead', 'behind_by': 0, 'merge_base_commit': {'sha': self.merge}}
        self.watcher = worker.AIMS_DEPLOYMENT
        self.api_root = f'/repos/{REPO}'
        self.overrides = {}
        self.reads = []
        self.current_tips = [self.current, self.current]

    def get(self, method, endpoint):
        self.assertEqual(method, 'GET')
        self.reads.append(endpoint)
        if endpoint == f'{self.api_root}/pulls/605':
            return self.source
        if endpoint == f'{self.api_root}/commits/main':
            return {'sha': self.current_tips.pop(0)}
        if endpoint == f'{self.api_root}/compare/{self.merge}...{self.current}':
            return self.graph
        stem = f'{self.api_root}/actions/workflows/'
        # Any aggregate lookup would make the fixtures fail: unrelated Actions
        # runs pushed the real old merge past the 100-record aggregate limit.
        self.assertTrue(endpoint.startswith(stem), endpoint)
        filename, params = endpoint.removeprefix(stem).split('/runs?')
        name = next(label for label, path in worker.WORKFLOWS.items() if filename == path)
        sha = worker.urllib.parse.parse_qs(params)['head_sha'][0]
        row = {'id': 11, 'head_sha': sha, 'name': name, 'head_branch': 'main',
               'event': 'workflow_run' if name == self.watcher else 'push',
               'status': 'completed', 'conclusion': 'skipped' if sha == self.merge else 'success'}
        rows = self.overrides.get((name, sha), [row])
        return rows if isinstance(rows, dict) else {'total_count': len(rows), 'workflow_runs': rows}

    def test_historical_skip_releases_using_exact_current_verified_descendant(self):
        with (patch.object(worker, 'gh', side_effect=self.get),
              patch.object(worker, 's3', return_value=({}, 'new')) as storage):
            self.assertTrue(worker.release_verified_pr(REPO, self.lease, 'old'))
        args, kwargs = storage.call_args
        self.assertEqual(args[:3], ('PUT', 'hive-repositories', worker.lease_key(REPO)))
        self.assertEqual(args[3]['status'], 'released')
        self.assertEqual(args[3]['releaseReason'], 'verified-current-descendant-deployment')
        self.assertEqual(args[3]['mergeSha'], self.merge)
        self.assertEqual(args[3]['deployedSha'], self.current)
        self.assertEqual(kwargs['condition'], {'if-match': 'old'})

    def test_exact_merge_deployment_does_not_need_fallback(self):
        self.overrides[(self.watcher, self.merge)] = [{
            'id': 19, 'name': self.watcher, 'head_sha': self.merge, 'head_branch': 'main',
            'event': 'workflow_run', 'status': 'completed', 'conclusion': 'success',
        }]
        with (patch.object(worker, 'gh', side_effect=self.get),
              patch.object(worker, 's3', return_value=({}, 'new')) as storage):
            self.assertTrue(worker.release_verified_pr(REPO, self.lease, 'old'))
        self.assertEqual(storage.call_args.args[3]['deployedSha'], self.merge)
        self.assertEqual(storage.call_args.args[3]['releaseReason'], 'verified-merge-deployment')
        self.assertNotIn(f'{self.api_root}/commits/main', self.reads)

    def test_non_ancestor_or_moved_main_never_releases_a_writer(self):
        for graph, current_tips in (
            (dict(self.graph, behind_by=1), [self.current]),
            (dict(self.graph, merge_base_commit={'sha': 'd'*40}), [self.current]),
            (self.graph, [self.current, 'd'*40]),
        ):
            self.graph, self.current_tips = graph, current_tips
            with (patch.object(worker, 'gh', side_effect=self.get), patch.object(worker, 's3') as storage):
                self.assertFalse(worker.release_verified_pr(REPO, self.lease, 'old'))
                storage.assert_not_called()

    def test_incomplete_checks_wrong_deploy_context_pending_newer_and_old_head_red_block_release(self):
        success = {'id': 11, 'head_sha': self.current, 'name': self.watcher, 'head_branch': 'main',
                   'event': 'workflow_run', 'status': 'completed', 'conclusion': 'success'}
        for overrides in (
            {(self.watcher, self.current): {'total_count': 2, 'workflow_runs': [success]}},
            {(self.watcher, self.current): [dict(success, head_branch='topic')]},
            {(self.watcher, self.current): [dict(success, head_sha=self.merge)]},
            {(self.watcher, self.current): [success, dict(success, id=12, status='in_progress', conclusion=None)]},
            {('CodeQL', self.head): []},
            {('AIMS CI', self.current): []},
        ):
            self.overrides, self.current_tips = overrides, [self.current, self.current]
            with (patch.object(worker, 'gh', side_effect=self.get), patch.object(worker, 's3') as storage):
                self.assertFalse(worker.release_verified_pr(REPO, self.lease, 'old'))
                storage.assert_not_called()

    def test_missing_validator_or_parallel_writer_keeps_release_fail_closed(self):
        with (patch.object(worker, 'gh', side_effect=self.get), patch.object(worker, 's3') as storage):
            self.assertFalse(worker.release_verified_pr(REPO, self.lease, None))
            storage.assert_not_called()
        with (patch.object(worker, 'gh', side_effect=self.get),
              patch.object(worker, 's3', return_value=(False, None)) as storage):
            self.assertFalse(worker.release_verified_pr(REPO, self.lease, 'old'))
            self.assertEqual(storage.call_args.kwargs['condition'], {'if-match': 'old'})

    def test_website_retains_exact_deployment_requirement(self):
        with patch.object(worker, 'checks_green', return_value=False), patch.object(worker, 'gh') as github:
            self.assertIsNone(worker.verified_pr_deployment(
                'Jonathan-Harris1975/jonathan-harris-website', self.merge, 'Website deployed integration'))
            github.assert_not_called()


if __name__ == '__main__':
    unittest.main()
