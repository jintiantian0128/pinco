import os
import tempfile
import unittest
from copy import deepcopy
from datetime import datetime,timezone,timedelta
from unittest.mock import patch
from fastapi.testclient import TestClient
import main,ops_metrics
from state_store import JsonFileStateStore

class OpsTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.store=JsonFileStateStore(os.path.join(self.tmp.name,'state.json'),main.default_beta_state)
        self.secret='NEVER_SHOW_PRIVATE_TEXT';self.uid='synthetic-private-account-a'
        self.now=datetime.now(timezone.utc)-timedelta(days=1)
        self.when=self.now.isoformat()
        self.state=main.default_beta_state()
        self.state['users']={
            self.uid:{'profile':{'created_at':self.when,'last_seen_at':self.when,'nickname':self.secret,'wechat_openid':self.secret},
                'messages':[{'content':self.secret}],
                'agent_tasks':[{'id':self.secret,'type':'job_recommendation','status':'completed','outcome':'met','updated_at':self.when,'input':self.secret},
                    {'type':'jd_resume','status':'completed','outcome':'partial','updated_at':(self.now-timedelta(days=1)).isoformat()},
                    {'type':self.secret,'status':self.secret,'outcome':self.secret,'updated_at':(self.now-timedelta(days=2)).isoformat()}],
                'jobs':[{'title':self.secret,'jd_text':self.secret,'materials':{'generated_at':self.when,'resume_bullets':[self.secret],'bullet_evidence_ids':['e1'],'evidence_ids':['e1']}}],
                'interview_sessions':[{'status':'completed','report':{'content':self.secret}},{'status':'active','report':{'content':self.secret}}]},
            'private-B':{'profile':{'created_at':'bad time','last_seen_at':None},'jobs':None}}
        self.state['pilot_feedback']=[{'user_id':self.uid,'return_intent':'yes','updated_at':self.when,'professional_value_score':5,'biggest_blocker':self.secret},
            {'user_id':'previous-deleted','return_intent':'no','updated_at':self.when}]
        self.state['expert_bookings']=[{'user_id':self.uid,'status_code':'intent_submitted','id':self.secret,'candidate_alias':self.secret}]
        self.store.save(self.state)
        for p in [patch.object(main,'_state_store',self.store),patch.object(main,'PINCO_ADMIN_TOKEN','a'*32)]:
            p.start();self.addCleanup(p.stop)
        self.client=TestClient(main.app);self.headers={'X-Pinco-Admin-Token':'a'*32};self.path='/api/v1/admin/users/overview'
    def g(self,**params):
        r=self.client.get(self.path,headers=self.headers,params=params)
        self.assertEqual(r.status_code,200,r.text)
        return r
    def test_authenticated_fixed_projection_and_no_write(self):
        before=self.store.load()
        self.assertEqual(self.client.get(self.path).status_code,403)
        r=self.g();d=r.json()
        self.assertEqual(d['account_count'],2);self.assertEqual(d['feedback']['responses'],1)
        self.assertEqual(d['feedback']['return_intents']['yes'],1)
        self.assertEqual(d['accounts_with_met_task'],1)
        self.assertEqual(d['task_quality']['task_count'],3)
        a=next(x for x in d['users'] if x['feedback_submitted'])
        b=next(x for x in d['users'] if not x['feedback_submitted'])
        self.assertEqual(a['registered_day'],(self.now+timedelta(hours=8)).date().isoformat())
        self.assertEqual(a['successful_tasks'],1);self.assertEqual(a['partial_tasks'],1)
        self.assertEqual(a['saved_jobs'],1);self.assertEqual(a['evidence_linked_materials'],1);self.assertEqual(a['completed_practices'],1)
        self.assertEqual(a['task_counts']['unknown'],1);self.assertEqual(a['booking_counts']['intent_submitted'],1)
        self.assertIsNone(b['saved_jobs']);self.assertIsNone(b['registered_day']);self.assertEqual(b['stage'],'unknown')
        for private in [self.secret,self.uid,'private-B','previous-deleted','professional_value_score','wechat_openid','biggest_blocker','resume_bullets','jd_text','candidate_alias']:
            self.assertNotIn(private,r.text)
        self.assertEqual(self.store.load(),before)
    def test_filters_pagination(self):
        x=self.g(page_size=1).json();y=self.g(page=2,page_size=1).json()
        self.assertEqual(x['total'],2);self.assertEqual(len(y['users']),1)
        self.assertNotEqual(x['users'][0]['user_ref'],y['users'][0]['user_ref'])
        self.assertEqual(self.g(page=3,page_size=1).json()['users'],[])
        day=(self.now+timedelta(hours=8)).date().isoformat()
        self.assertEqual(self.g(stage='feedback',status='completed',date_from=day,date_to=day).json()['total'],1)
        self.assertEqual(self.g(date_from=(self.now+timedelta(days=2,hours=8)).date().isoformat()).json()['total'],0)
        for params in [{'page_size':101},{'page':0},{'stage':self.secret},{'status':self.secret},{'date_from':'2026-12-22','date_to':'2026-12-21'}]:
            self.assertEqual(self.client.get(self.path,headers=self.headers,params=params).status_code,422)
    def test_overview_never_returns_account_rows_or_raw_values_and_partial_failure_is_null(self):
        path='/api/v1/admin/operations'
        self.assertEqual(self.client.get(path).status_code,403)
        with patch.object(main,'with_market',side_effect=RuntimeError(self.secret)):
            r=self.client.get(path,headers=self.headers)
        self.assertEqual(r.status_code,200,r.text)
        d=r.json();self.assertIsNone(d['market']);self.assertIsNotNone(d['users']);self.assertIsNotNone(d['business'])
        self.assertNotIn('users',d['users'])
        self.assertNotIn('user_ref',r.text)
        self.assertNotIn(self.secret,r.text)
        self.assertNotIn(self.uid,r.text)
    def test_unavailable_is_not_zero(self):
        with patch.object(main,'load_beta_state',side_effect=RuntimeError(self.secret)):
            r=self.client.get(self.path,headers=self.headers)
            self.assertEqual(r.status_code,503);self.assertNotIn(self.secret,r.text)
        state=deepcopy(self.state);state['pilot_feedback']=None
        state['users'][self.uid]['profile']['last_seen_at']=(self.now+timedelta(days=10)).isoformat()
        d=ops_metrics.build(state,self.now)
        self.assertIsNone(d['feedback']['responses']);self.assertIsNone(d['feedback']['return_intents'])
        self.assertTrue(all(x['feedback_submitted'] is None for x in d['users']))
        self.assertTrue(all(x['last_started_day'] is None for x in d['users']))
    def test_empty_sample_and_user_edited_material(self):
        d=ops_metrics.build({'users':{},'pilot_feedback':[]},self.now)
        self.assertEqual(d['account_count'],0);self.assertEqual(d['feedback']['responses'],0);self.assertIsNone(d['task_quality']['completion_rate'])
        state=deepcopy(self.state);state['users'][self.uid]['jobs'][0]['materials']['user_edited']=True
        d=ops_metrics.build(state,self.now)
        self.assertEqual(next(x for x in d['users'] if x['feedback_submitted'])['evidence_linked_materials'],0)

if __name__=='__main__':
    unittest.main()
