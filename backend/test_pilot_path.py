from datetime import datetime, timezone
from unittest import TestCase
from unittest.mock import patch
from fastapi.testclient import TestClient
import main
import ops_metrics as ops


class PilotPath(TestCase):
    at = '2026-12-28T15:59:00'
    after = '2026-12-28T16:02:00'
    now = datetime(2026, 12, 29, 2, tzinfo=timezone.utc)

    def setUp(self):
        self.user = {'profile': {'wechat_bound': True}}
        self.state = {'users': {'secret-name': self.user}}

    def summary(self):
        return ops.pilot_summary(self.state, self.now)

    def test_verified_goals_roll_over_at_shanghai_midnight(self):
        u = self.user
        ops.pilot_entry(u, 'weapp', 'release', 'xhs', self.at)
        ops.pilot_entry(u, 'weapp', 'release', 'wechat', self.after)
        ops.pilot_step(u, 'feedback', self.at)
        task = dict(type='job_recommendation', created_at=self.at, updated_at=self.after)
        u['agent_tasks'] = []
        for status, outcome in [('failed','met'), ('completed','partial'), ('no_results','empty')]:
            entry = dict(task, status=status, outcome=outcome)
            u['agent_tasks'].append(entry)
            ops.pilot_task(u, entry)
        self.assertEqual(self.summary()['total']['completed'], 0)
        ops.pilot_task(u, dict(task, status='completed', outcome='met'))
        ops.pilot_step(u, 'completed', self.after, 'interview', self.after)
        self.assertEqual(self.summary()['total']['feedback'], 0)
        ops.pilot_step(u, 'feedback', self.after)
        d = self.summary()
        self.assertEqual(d['day'], '2026-12-29')
        self.assertEqual(d['today'], dict(entered=0, started=0, completed=1, feedback=1, saved=0))
        self.assertEqual(d['first_task']['job_recommendation'], 1)
        self.assertEqual(d['channels']['xhs']['rate'], 1)
        self.assertIsNone(d['channels']['wechat']['rate'])
        self.assertEqual(d['recommendations_7d'], dict(met=0, partial=1, no_results=1, failed=1, unknown=0))
        self.assertNotIn('secret-name', str(d))

    def test_no_inference_from_device_environment_legacy_or_untrusted_text(self):
        u = self.user
        for platform, env, bound in [('weapp','trial',True), ('weapp','release',False),
                                     ('healthcheck','release',True), ('weapp','',True)]:
            u['profile']['wechat_bound'] = bound
            ops.pilot_entry(u, platform, env, 'xhs', self.at)
            self.assertNotIn('pilot_path', u)
        ops.pilot_entry(u, 'weapp', 'release', 'secret-name', self.after)
        self.assertNotIn('secret-name', str(u))
        ops.pilot_step(u, 'saved', self.after)
        ops.pilot_step(u, 'completed', self.after, 'interview', self.at)
        self.assertEqual(self.summary()['total']['completed'], 0)
        ops.pilot_entry(u, 'weapp', 'develop', 'xhs', self.after)
        ops.pilot_step(u, 'completed', self.after, 'jd_resume', self.after)
        d = self.summary()
        self.assertEqual(d['channels']['unknown']['saved'], 1)
        self.assertEqual(d['total']['completed'], 0)
        ops.pilot_entry(u, 'weapp', 'release', 'xhs', self.after)
        ops.pilot_step(u, 'completed', self.after, 'interview', self.after)
        self.assertEqual(self.summary()['first_task']['interview'], 1)

    def test_real_bootstrap_save_and_aggregate_with_fake_local_state(self):
        state = main.default_beta_state()
        client = TestClient(main.app)
        with patch.object(main, 'load_beta_state', return_value=state), \
             patch.object(main, 'save_beta_state'), patch.object(main, 'with_market', side_effect=RuntimeError), \
             patch.object(main, 'PINCO_ADMIN_TOKEN', 'a'*32), \
             patch.object(main, 'exchange_wechat_code', return_value={'openid':'synthetic-openid'}):
            entry = client.post('/api/v1/miniapp/bootstrap', json=dict(device_id='fake', code='fake',
                                platform='weapp', client_env='release', pinco_src='referral'))
            self.assertEqual(entry.status_code, 200)
            self.assertNotIn('pilot_path', entry.text)
            uid = entry.json()['user']['user_id']
            main._save_agent_task(uid, dict(id='synthetic', type='jd_resume', status='completed',
                                           created_at=main.now_iso(), outcome='met'))
            route = '/api/v1/admin/operations'
            self.assertEqual(client.get(route).status_code, 403)
            response = client.get(route, headers={'X-Pinco-Admin-Token':'a'*32})
            self.assertNotIn(uid, response.text)
            self.assertEqual(response.json()['pilot']['channels']['referral']['completed'], 1)
