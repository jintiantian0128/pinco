import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import React from 'react'

function compile(file, imports={}) {
  const {outputText}=ts.transpileModule(readFileSync('src/'+file,'utf8'), {fileName:file,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,jsx:ts.JsxEmit.React}})
  const exports={}
  new Function('exports','require',outputText)(exports,id=>imports[id])
  return exports
}
const old=compile('data/articles.ts').gardenArticles
const seed=JSON.parse(readFileSync('../backend/articles_seed.json','utf8')).map(({status,...row})=>row)
const newer=seed.slice(12)
function service(initialStorage=new Map()){
  const queue=[]
  const calls=[]
  const api=compile('services/articles.ts',{
    '@tarojs/taro':{default:{getStorageSync:key=>initialStorage.get(key),setStorageSync:(key,val)=>initialStorage.set(key,JSON.parse(JSON.stringify(val)))}},
    './api':{apiRequest:async path=>{calls.push(path);const next=queue.shift();if(typeof next==='function')return next();if(next instanceof Error||next?.statusCode)throw next;return next}},
    '@/data/articles':{gardenArticles:old}
  })
  return {api,queue,calls,initialStorage}
}

test('legacy article source is unchanged; seed has exact 12 original + 12 new public sources',()=>{
  assert.deepEqual(seed.slice(0,12),old)
  assert.equal(seed.length,24)
  assert.equal(new Set(seed.map(a=>a.id)).size,24)
  assert.equal(newer.filter(a=>a.id.endsWith('-deep')).length,6)
  assert.equal(newer.filter(a=>a.id.endsWith('-quick')).length,6)
  for(const row of newer){
    assert.ok(row.content.join(' ').includes('https://'),row.id)
    assert.doesNotMatch(row.content.join(' '),/bytedance.sg.larkoffice.com|封面：|#AI产品经理/)
  }
})
test('online catalog 24 and new detail exact ID',async()=>{
  const s=service()
  s.queue.push({articles:seed},{article:newer[0]})
  const catalog=await s.api.loadArticleCatalog()
  assert.equal(catalog.articles.length,24)
  assert.equal(catalog.offline,false)
  const detail=await s.api.loadArticleDetail(newer[0].id)
  assert.equal(detail.article.id,newer[0].id)
  assert.equal(detail.offline,false)
  assert.equal(s.calls[1],'/api/v1/articles/'+newer[0].id)
})
test('known absent legacy never reappears after list failure or restart',async()=>{
  const s=service();s.queue.push({articles:seed.filter(a=>a.id!==old[0].id)},Error('offline'),Error('offline'))
  await s.api.loadArticleCatalog()
  const list=await s.api.loadArticleCatalog()
  assert.equal(list.articles.length,11)
  assert.equal(list.offline,true)
  assert.equal((await s.api.loadArticleDetail(old[0].id)).article,null)
  const reopened=service(s.initialStorage);reopened.queue.push(Error('offline'))
  assert.equal((await reopened.api.loadArticleCatalog()).articles.length,11)
})
test('first offline old content allowed, authoritative detail 404 blocks permanently until online again',async()=>{
  const s=service();s.queue.push(Error('offline'),{statusCode:404},Error('offline'),Error('offline'),Error('offline'),{article:old[0]})
  assert.equal((await s.api.loadArticleCatalog()).articles.length,12)
  const denied=await s.api.loadArticleDetail(old[0].id)
  assert.equal(denied.article,null);assert.equal(denied.offline,false)
  assert.equal((await s.api.loadArticleDetail(old[0].id)).article,null)
  assert.equal((await s.api.loadArticleDetail(old[1].id)).article.id,old[1].id)
  assert.equal((await s.api.loadArticleDetail(newer[0].id)).article,null)
  assert.equal((await s.api.loadArticleDetail(old[0].id)).article.id,old[0].id)
})
test('mismatched or malformed remote payload does not display wrong article',async()=>{
  const s=service();s.queue.push({article:old[2]}, {articles:[{id:'x',title:'missing'}]})
  assert.equal((await s.api.loadArticleDetail(newer[0].id)).article,null)
  const invalid=await s.api.loadArticleCatalog()
  assert.equal(invalid.offline,true);assert.equal(invalid.articles.length,12)
})
test('late list response cannot resurrect newer authoritative missing ID',async()=>{
  const s=service();let release
  s.queue.push(()=>new Promise(r=>release=r),{statusCode:404})
  const slow=s.api.loadArticleCatalog()
  await s.api.loadArticleDetail(old[0].id)
  release({articles:seed})
  assert.ok(!(await slow).articles.some(a=>a.id===old[0].id))
})
test('published list followed by hidden list rejects earlier detail response',async()=>{
  const s=service();let release
  s.queue.push(()=>new Promise(r=>release=r),{articles:seed.filter(a=>a.id!==old[0].id)})
  const slow=s.api.loadArticleDetail(old[0].id)
  await s.api.loadArticleCatalog()
  release({article:old[0]})
  assert.equal((await slow).article,null)
})

// Mount real TSX trees with a minimal deterministic hook harness. Only network/nav mocks.
function mount(file, articleService, id='') {
  const hooks=[], effects=[], calls=[]
  let i=0,show,load,share
  const no=()=>{}
  const react={default:React,useRef(value){const idx=i++;return hooks[idx]??(hooks[idx]={current:value})},
    useMemo:fn=>fn(),useState(value){const idx=i++;if(!(idx in hooks))hooks[idx]=typeof value==='function'?value():value;return [hooks[idx],next=>{hooks[idx]=typeof next==='function'?next(hooks[idx]):next}]},
    useEffect(fn,deps){const idx=i++;const last=hooks[idx];if(!last||JSON.stringify(last.deps)!==JSON.stringify(deps)){effects.push(()=>{last?.cleanup?.();hooks[idx]={deps,cleanup:fn()}})}}}
  const app=compile(file,{
    react,'@tarojs/components':new Proxy({},{get:(_,key)=>key}),
    '@tarojs/taro':{default:{navigateTo:o=>calls.push(o.url),switchTab:async o=>calls.push(o.url),showToast:no},
      useDidShow:fn=>{show=fn},useLoad:fn=>{load=fn},useShareAppMessage:fn=>{share=fn}},
    './index.module.scss':{default:{}},'@/services/articles':articleService,
    '@/hooks/usePageAnalytics':{usePageAnalytics:no},
    '@/store/usePincoStore':{usePincoStore:fn=>fn({seedConversation:(...args)=>{calls.push(args);return Promise.resolve()}})}
  }).default
  function render(){i=0;const el=app();const labels=[],clicks=new Map(),inputs=[];function scan(v,click){
    if(Array.isArray(v))return v.forEach(x=>scan(x,click));if(typeof v==='string'||typeof v==='number'){labels.push(String(v));if(click&&!clicks.has(String(v)))clicks.set(String(v),click);return}
    if(!v?.props)return;if(v.props.onInput) inputs.push(v.props.onInput);scan(v.props.children,v.props.onClick||click)}
    scan(el)
    while(effects.length)effects.shift()()
    return {labels,click:key=>{assert.ok(clicks.has(key),key);return clicks.get(key)()},input:value=>inputs[0]({detail:{value}})}
  }
  return {render,calls,show:()=>show(),load:()=>load({id}),share:()=>share()}
}
const settle=()=>new Promise(resolve=>setImmediate(resolve))
test('actual Hub uses remote titles, search/category, correct navigation and offline label',async()=>{
  const m=mount('pages/hub/index.tsx',{offlineArticles:()=>old,loadArticleCatalog:async()=>({articles:seed,offline:false})})
  m.render();m.show();await settle();let r=m.render()
  assert.ok(r.labels.includes(newer[0].title))
  r.input('Harness');r=m.render()
  assert.ok(r.labels.includes(newer[2].title))
  assert.ok(!r.labels.includes(newer[0].title))
  r.input('');r=m.render()
  r.click('数据与评测');r=m.render()
  assert.ok(r.labels.includes(newer[6].title))
  assert.ok(!r.labels.includes(newer[0].title))
  r.click(newer[6].title)
  assert.equal(m.calls.at(-1),'/pages/article/index?id='+newer[6].id)
})
test('actual detail share/practice uses requested new article, missing ID never shows another article',async()=>{
  const m=mount('pages/article/index.tsx',{loadArticleDetail:async id=>({article:seed.find(x=>x.id===id)||null,offline:false,unavailable:false})},newer[1].id)
  m.render();m.load();m.render();await settle();const r=m.render()
  assert.ok(r.labels.includes(newer[1].title))
  assert.equal(m.share().path,'/pages/article/index?id='+newer[1].id)
  await r.click('带着文章去实战')
  assert.match(m.calls[0][1],new RegExp(newer[1].title.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')))
  assert.ok(m.calls[0][1].includes(newer[1].highlight))
  assert.equal(m.calls[1],'/pages/conversation/index')
  const missing=mount('pages/article/index.tsx',{loadArticleDetail:async()=>({article:null,offline:true,unavailable:true})},'missing')
  missing.render();missing.load();missing.render();await settle();const failed=missing.render()
  assert.ok(failed.labels.includes('离线暂不可加载此文章'))
  assert.ok(!failed.labels.includes(old[0].title))
  assert.equal(missing.share().path,'/pages/hub/index')
})
