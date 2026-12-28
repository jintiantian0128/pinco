import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from fastapi.testclient import TestClient
from fastapi import HTTPException
import main
from articles import article_transaction, ensure_article_seed, seed_items, payload
from state_store import JsonFileStateStore

class OfficialArticleTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store=JsonFileStateStore(os.path.join(tmp.name,'state.json'),main.default_beta_state)
        self.store.save({'users':{'synthetic-only':{'private':'not public'}}})
        for name,value in (('_state_store',self.store),('PINCO_ADMIN_TOKEN','unit-admin')):
            p=patch.object(main,name,value);p.start();self.addCleanup(p.stop)
        self.api=TestClient(main.app)
        self.h={'X-Pinco-Admin-Token':'unit-admin'}
        self.base='/api/v1/admin/articles'
        self.file=self.store.file_path+'.articles.sqlite3'
    def item(self,id='first',status='published',title='文章原文'):
        return dict(id=id,category='Agent设计',title=title,subtitle='副标题',highlight='重点',reads='Pinco学姐 · 精读',content=['原文及公开参考 https://example.org/source'],sections=[],status=status)
    def ingest(self,items,preview=True):
        return self.api.post(self.base+'/import',headers=self.h,json=dict(articles=items,preview=preview))
    def published(self):
        r=self.api.get('/api/v1/articles');self.assertEqual(r.status_code,200,r.text);return r.json()['articles']
    def admin(self):
        r=self.api.get(self.base,headers=self.h);self.assertEqual(r.status_code,200,r.text);return r.json()['articles']
    def test_seed_migration_public_content_and_restart(self):
        before=self.store.load()
        self.assertFalse(os.path.exists(self.file))
        self.assertEqual(self.api.get(self.base).status_code,403)
        self.assertFalse(os.path.exists(self.file))
        current=self.published()
        self.assertEqual(len(current),24)
        self.assertTrue(os.path.exists(self.file))
        expected={i.id:{k:v for k,v in payload(i).items() if k!='status'} for i in seed_items()}
        self.assertEqual({row['id']:row for row in current},expected)
        for row in current:
            self.assertEqual(self.api.get('/api/v1/articles/'+row['id']).json(),{'article':row})
            self.assertNotIn('revision',row)
            self.assertNotIn('status',row)
        self.assertEqual(self.store.load(),before)
        fresh=JsonFileStateStore(self.store.file_path,main.default_beta_state)
        with patch.object(main,'_state_store',fresh):
            self.assertEqual(self.published(),current)
        seeded=self.admin()
        self.assertEqual(self.ingest([payload(x) for x in seed_items()],False).json()['unchanged'],[x.id for x in seed_items()])
        self.assertEqual(self.admin(),seeded)
    def test_auth_preview_publish_and_private_state_unchanged(self):
        before=self.store.load()
        seed=self.admin()
        self.assertEqual(self.api.post(self.base+'/import',json={'articles':[self.item()],'preview':False}).status_code,403)
        preview=self.ingest([self.item()])
        self.assertEqual(preview.status_code,200,preview.text)
        self.assertEqual(preview.json()['created'],['first'])
        self.assertTrue(preview.json()['preview'])
        self.assertEqual(self.admin(),seed)
        imported=self.ingest([self.item(),self.item('draft','draft')],False)
        self.assertEqual(imported.status_code,200,imported.text)
        self.assertEqual(len(self.published()),25)
        self.assertEqual(self.api.get('/api/v1/articles/draft').status_code,404)
        detail=self.api.get('/api/v1/articles/first').json()['article']
        self.assertNotIn('status',detail);self.assertNotIn('revision',detail)
        self.assertNotIn('private',str(detail))
        self.assertEqual(detail['content'],self.item()['content'])
        self.assertEqual(self.store.load(),before)
    def test_atomic_import_idempotency_and_hidden_not_reseeded(self):
        self.assertEqual(self.ingest([self.item()],False).status_code,200)
        before=self.admin()
        self.assertEqual(self.ingest([self.item()],False).json()['unchanged'],['first'])
        self.assertEqual(self.ingest([self.item('new'),self.item(title='changed')],False).status_code,409)
        self.assertEqual(self.ingest([self.item('valid'),{**self.item('bad'),'title':''}],False).status_code,422)
        self.assertEqual(self.ingest([self.item('duplicate'),self.item('duplicate')],False).status_code,422)
        self.assertEqual(self.ingest([{**self.item('bad'),'reads':'100次浏览'}],False).status_code,422)
        self.assertEqual(self.ingest([{**self.item('bad'),'extra':'unknown'}],False).status_code,422)
        self.assertEqual(self.admin(),before)
        legacy=payload(seed_items()[0])
        hidden=self.api.put(self.base+'/'+legacy['id'],headers=self.h,json={'article':{**legacy,'status':'hidden'},'expected_revision':1})
        self.assertEqual(hidden.status_code,200,hidden.text)
        self.assertEqual(hidden.json()['article']['revision'],2)
        self.assertEqual(self.api.get('/api/v1/articles/'+legacy['id']).status_code,404)
        self.assertEqual(self.ingest([legacy],False).status_code,409)
        stale=self.api.put(self.base+'/'+legacy['id'],headers=self.h,json={'article':legacy,'expected_revision':1})
        self.assertEqual(stale.status_code,409)
        self.assertEqual(ensure_article_seed(self.store)['published'],24)
        fresh=JsonFileStateStore(self.store.file_path,main.default_beta_state)
        with patch.object(main,'_state_store',fresh):
            self.assertEqual(self.api.get('/api/v1/articles/'+legacy['id']).status_code,404)
        republish=self.api.put(self.base+'/'+legacy['id'],headers=self.h,json={'article':legacy,'expected_revision':2})
        self.assertEqual(republish.status_code,200)
        self.assertEqual(len(self.published()),25)
    def test_concurrent_initialization_and_empty_batch(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        barrier = Barrier(8)
        def init(_):
            barrier.wait()
            return ensure_article_seed(self.store)
        with ThreadPoolExecutor(max_workers=8) as pool:
            results=list(pool.map(init,range(8)))
        self.assertEqual(results,[{'online':True,'published':24}]*8)
        self.assertEqual(len(self.published()),24)
        before=self.admin()
        self.assertEqual(self.ingest([],False).status_code,422)
        self.assertEqual(self.admin(),before)
        row=before[0]
        original={k:v for k,v in row.items() if k not in ['revision','updated_at']}
        changed={**original,'title':original['title']+'（修订）'}
        response=self.api.put(self.base+'/'+original['id'],headers=self.h,json={'article':changed,'expected_revision':1})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.ingest([changed],False).json()['unchanged'],[original['id']])
        self.assertEqual(self.ingest([original],False).status_code,409)
        self.assertEqual(self.api.get('/api/v1/articles/'+original['id']).json()['article']['title'],changed['title'])

    def test_mysql_article_catalog_locks_and_rolls_back(self):
        class DB:
            def __init__(self):self.row=None;self.log=[]
            def connect(self):return Connection(self)
        class Connection:
            def __init__(self,db):self.db=db;self.pending=db.row
            def cursor(self):return self
            def __enter__(self):return self
            def __exit__(self,*args):return False
            def execute(self,sql,args=()):
                self.db.log.append((sql,args))
                if sql.startswith('INSERT IGNORE') and self.pending is None:self.pending=args[0]
                elif sql.startswith('UPDATE'):self.pending=args[0]
            def fetchone(self):return (self.pending,) if self.pending is not None else None
            def commit(self):self.db.row=self.pending;self.db.log.append(('commit',()))
            def rollback(self):self.db.log.append(('rollback',()))
            def close(self):pass
        db=DB()
        store=SimpleNamespace(backend_name='mysql',articles_table='unit_articles',_connect=db.connect)
        self.assertEqual(ensure_article_seed(store)['published'],24)
        self.assertEqual(len(json.loads(db.row)),24)
        self.assertTrue(any('FOR UPDATE' in sql and 'unit_articles' in sql for sql,_ in db.log))
        self.assertFalse(any('pinco_state' in sql for sql,_ in db.log))
        before=db.row
        def fail(catalog):
            catalog['other']={}
            raise HTTPException(409,'synthetic conflict')
        with self.assertRaises(HTTPException):article_transaction(store,True,fail)
        self.assertEqual(db.row,before)
        self.assertEqual(db.log[-1][0],'rollback')
        db.log.clear()
        self.assertEqual(ensure_article_seed(store)['published'],24)
        self.assertFalse(any(sql.startswith(('INSERT','UPDATE')) for sql,_ in db.log))
    def test_admin_console_contains_separate_article_flow(self):
        html=main.admin_console().body.decode()
        for token in ('data-tab="articles"','articlePreview','articlePublish','articlePreviewText','expected_revision:revision','api(articlePath','invalidateArticlePreview'):
            self.assertIn(token, html)

if __name__=='__main__':
    unittest.main()
