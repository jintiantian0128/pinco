"""Official academy catalog. Separate from community posts and private user state."""
from datetime import datetime, timezone
import json
import os
import re
import sqlite3
from pathlib import Path
from typing import Literal
from fastapi import HTTPException, Header
from pydantic import BaseModel, Field, ConfigDict, StrictBool, model_validator

PUBLIC_FIELDS = ('id','category','title','subtitle','highlight','reads','content','sections')
SEED_PATH = Path(__file__).with_name("articles_seed.json")

class ArticleSection(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    heading: str = Field(min_length=1, max_length=180)
    body: str = Field(min_length=1, max_length=8000)
    bullets: list[str] = Field(default_factory=list, max_length=30)
    practice: str | None = Field(default=None, max_length=4000)

class ArticleInput(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str = Field(pattern=r'^[a-z0-9][a-z0-9-]{0,99}$')
    category: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=200)
    subtitle: str = Field(min_length=1, max_length=500)
    highlight: str = Field(min_length=1, max_length=1000)
    reads: str = Field(min_length=1, max_length=100)
    content: list[str] = Field(default_factory=list, max_length=80)
    sections: list[ArticleSection] = Field(default_factory=list, max_length=50)
    status: Literal['draft','published','hidden']

    @model_validator(mode='after')
    def validate_body(self):
        fields = [self.category,self.title,self.subtitle,self.highlight,self.reads,*self.content]
        for section in self.sections:
            fields.extend((section.heading,section.body,*section.bullets))
            if section.practice is not None: fields.append(section.practice)
        if not (self.content or self.sections) or any(not value.strip() or len(value)>8000 or '\x00' in value for value in fields):
            raise ValueError('文章字段不能为空或超长')
        if re.search(r'\d[\d.,万千+]*\s*(?:人?阅读|次浏览|点赞|reads)',self.reads,re.I) or re.fullmatch(r'\s*[\d.,万千+]+\s*',self.reads):
            raise ValueError('reads仅展示编辑标签，不填写虚构流量')
        headings=[s.heading for s in self.sections]
        if len(headings)!=len(set(headings)):
            raise ValueError('章节标题不可重复')
        if len(json.dumps(self.model_dump(),ensure_ascii=False))>60000:
            raise ValueError('文章超长')
        return self

class ArticleImport(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    articles: list[ArticleInput] = Field(min_length=1,max_length=100)
    preview: StrictBool = True

class ArticleUpdate(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    article: ArticleInput
    expected_revision: int = Field(ge=1)

def now_iso():
    return datetime.now(timezone.utc).isoformat()

def public(row):
    return {k: row[k] for k in PUBLIC_FIELDS if k in row}

def payload(item):
    # Preserve optional legacy sections exactly, with no invented defaults.
    return item.model_dump(exclude_unset=True, exclude_none=True)

def same(row,item):
    return {k:v for k,v in row.items() if k not in {'updated_at','revision'}}==payload(item)

def encoded(catalog):
    out=json.dumps(catalog,ensure_ascii=False,separators=(',',':'))
    if len(catalog)>1000 or len(out.encode('utf8'))>8_000_000:
        raise HTTPException(422,'文章库容量达到上限')
    return out

def article_transaction(store,write,operation):
    """One atomic dedicated catalog, never load/save the user state blob."""
    try:
        if store.backend_name=='file':
            path=store.file_path+'.articles.sqlite3'
            if not write and not os.path.exists(path):
                return operation({})
            if write:
                os.makedirs(os.path.dirname(path) or '.',exist_ok=True)
            conn=sqlite3.connect(path,timeout=10)
            try:
                if write:
                    conn.execute('BEGIN IMMEDIATE')
                    conn.execute('CREATE TABLE IF NOT EXISTS article_catalog (catalog_id INTEGER PRIMARY KEY,catalog_json TEXT NOT NULL)')
                try:
                    row=conn.execute('SELECT catalog_json FROM article_catalog WHERE catalog_id=1').fetchone()
                except sqlite3.OperationalError as error:
                    # Another worker may have created the empty DB file but not
                    # committed the table yet. Only this exact absence means
                    # uninitialized; all other errors remain fail-closed.
                    if not write and str(error) == 'no such table: article_catalog':
                        return operation({})
                    raise
                catalog=json.loads(row[0]) if row else {}
                before=encoded(catalog)
                result=operation(catalog)
                if write:
                    after=encoded(catalog)
                    if after!=before:
                        conn.execute('INSERT INTO article_catalog(catalog_id,catalog_json) VALUES (1,?) ON CONFLICT(catalog_id) DO UPDATE SET catalog_json=excluded.catalog_json',(after,))
                    conn.commit()
                return result
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        if store.backend_name=='mysql':
            conn=store._connect()
            try:
                with conn.cursor() as cursor:
                    table=store.articles_table
                    if write:
                        cursor.execute(f'INSERT IGNORE INTO `{table}` (catalog_id,catalog_json) VALUES (1,%s)',('{}',))
                    query=f'SELECT catalog_json FROM `{table}` WHERE catalog_id=1'+(' FOR UPDATE' if write else '')
                    cursor.execute(query)
                    row=cursor.fetchone()
                    catalog=json.loads(row[0]) if row else {}
                    before=encoded(catalog)
                    result=operation(catalog)
                    if write:
                        after=encoded(catalog)
                        if after!=before:
                            cursor.execute(f'UPDATE `{table}` SET catalog_json=%s WHERE catalog_id=1',(after,))
                conn.commit()
                return result
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
        raise HTTPException(503,'当前存储不支持独立文章库')
    except HTTPException:
        raise
    except Exception as error:
        # Do not expose database errors or connection details to clients.
        raise HTTPException(503,'学社文章库暂不可用，请稍后重试') from error

def seed_items():
    data=json.loads(SEED_PATH.read_text(encoding='utf-8'))
    items=[ArticleInput.model_validate(item) for item in data]
    if len(items)!=24 or len({x.id for x in items})!=24 or any(x.status!='published' for x in items):
        raise RuntimeError('学社初始内容必须为24篇唯一已发布文章')
    return items

def ensure_article_seed(store):
    """Authorized one-time migration. Never overwrite or unhide operator edits."""
    def counts(catalog):
        return {'online': bool(catalog), 'published':sum(row['status']=='published' for row in catalog.values())}
    current=article_transaction(store,False,counts)
    if current['online']:
        return current
    items=seed_items()
    def initialize(catalog):
        if not catalog:
            updated=now_iso()
            catalog.update({item.id:{**payload(item),'revision':1,'updated_at':updated} for item in items})
        return counts(catalog)
    return article_transaction(store,True,initialize)

def register_article_routes(app,get_state_store,require_admin_token):
    def tx(write,operation):
        store=get_state_store()
        ensure_article_seed(store)
        return article_transaction(store,write,operation)

    @app.get('/api/v1/articles')
    def list_articles():
        return tx(False,lambda catalog:{'articles':[public(row) for row in catalog.values() if row['status']=='published']})

    @app.get('/api/v1/articles/{article_id}')
    def article_detail(article_id:str):
        def read(catalog):
            row=catalog.get(article_id)
            if not row or row['status']!='published':
                raise HTTPException(404,'文章不存在或尚未发布')
            return {'article':public(row)}
        return tx(False,read)

    @app.get('/api/v1/admin/articles')
    def admin_articles(x_pinco_admin_token:str|None=Header(default=None)):
        require_admin_token(x_pinco_admin_token)
        return tx(False,lambda catalog:{'articles':list(catalog.values())})

    @app.post('/api/v1/admin/articles/import')
    def import_articles(request:ArticleImport,x_pinco_admin_token:str|None=Header(default=None)):
        require_admin_token(x_pinco_admin_token)
        ids=[item.id for item in request.articles]
        if len(ids)!=len(set(ids)):
            raise HTTPException(422,'批次包含重复文章 ID')
        def ingest(catalog):
            created=[]; unchanged=[]
            for item in request.articles:
                existing=catalog.get(item.id)
                if existing is None:
                    created.append(item.id)
                elif same(existing,item):
                    unchanged.append(item.id)
                else:
                    raise HTTPException(409,f'文章 {item.id} 已存在且内容或状态不同，请显式更新并提供 revision')
            proposed=dict(catalog)
            for item in request.articles:
                if item.id in created:
                    proposed[item.id]={**payload(item),'revision':1,'updated_at':now_iso()}
            encoded(proposed)
            if not request.preview:
                catalog.update(proposed)
            return {'preview':request.preview,'created':created,'unchanged':unchanged,'count':len(proposed)}
        return tx(not request.preview,ingest)

    @app.put('/api/v1/admin/articles/{article_id}')
    def update_article(article_id:str,request:ArticleUpdate,x_pinco_admin_token:str|None=Header(default=None)):
        require_admin_token(x_pinco_admin_token)
        if request.article.id!=article_id:
            raise HTTPException(422,'文章 ID 不可修改')
        def update(catalog):
            row=catalog.get(article_id)
            if not row:
                raise HTTPException(404,'文章不存在')
            if row['revision']!=request.expected_revision:
                raise HTTPException(409,'文章 revision 已更新，请重新读取')
            if same(row,request.article):
                return {'article':row}
            new={**payload(request.article),'revision':row['revision']+1,'updated_at':now_iso()}
            catalog[article_id]=new
            return {'article':new}
        return tx(True,update)
