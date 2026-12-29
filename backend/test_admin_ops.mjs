import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
const require=createRequire(new URL('../pinco-miniapp/package.json',import.meta.url))
const {JSDOM}=require('jsdom')
const html=readFileSync(new URL('./admin_console.html',import.meta.url),'utf8')
const code=html.match(/<script>([\s\S]*?)<\/script>/)[1]
const response=(status,body)=>({ok:status>=200&&status<300,status,json:async()=>body})
const summary={generated_at:'2026-12-28',release_sha:'abc123',users:{account_count:2,recent_started_accounts:1,recent_task_updated_accounts:1,accounts_with_met_task:1,task_count_known_accounts:2,accounts_with_progress:1,feedback:{responses:1,return_intents:{yes:1}},task_quality:{task_count:3,completion_rate:.5,failed:1,no_results:0}},business:{applications:{pending:1,changes_requested:0},bookings:{intent_submitted:1,completed:0},reports:{pending:1},bound_approved_non_demo_experts:1},market:{active:4,unverified:1,expired:2},articles:{published:24,draft:0,hidden:0}}
function fixture(){
 const dom=new JSDOM(html,{url:'https://pinco.example/admin',runScripts:'outside-only'})
 const w=dom.window,d=w.document,calls=[],routes=new Map()
 let logins=0
 w.HTMLElement.prototype.scrollIntoView=()=>{}
 w.confirm=()=>true
 const defaults={
  '/api/v1/admin/operations':summary,
  '/api/v1/admin/metrics/pmf':{decision_metrics:{}},
  '/api/v1/miniapp/readiness':{ready_count:2,total_count:2,items:[{key:'model_service',ready:true},{key:'durable_state',ready:true}]},
  '/health':{status:'online'},
  '/api/v1/admin/users/overview':{users:[{user_ref:'fake-ref',registered_day:'2026-12-21',last_started_day:'2026-12-22',stage:'progressed',latest_task:{type:'job_recommendation',status:'completed',outcome:'met',updated_day:'2026-12-22'},successful_tasks:1,saved_jobs:2,evidence_linked_materials:0,completed_practices:0,feedback_submitted:false}],total:1,note:'仅合成账户记录'},
  '/api/v1/admin/expert-applications':{applications:[]},
  '/api/v1/admin/community/reports':{reports:[]},
  '/api/v1/admin/articles':{articles:[]},
  '/api/v1/admin/developer-notifications':{notifications:[]},
  '/api/v1/admin/expert-bookings':{bookings:[]},
  '/api/v1/admin/events':{events:[],event_counts:{},total_events:0}
 }
 w.fetch=async(url,opts={})=>{
  const u=new URL(url),path=u.pathname;calls.push({path,query:u.search,method:opts.method||'GET',token:opts.headers?.['X-Pinco-Admin-Token']})
  if(path==='/api/v1/admin/login')return response(200,{access_token:'test-session-'+(++logins)})
  if(routes.has(path))return routes.get(path)(u,opts)
  if(path==='/api/v1/admin/pilot-summary')return response(401,{})
  return defaults[path]===undefined?response(404,{detail:'fixture path unavailable'}):response(200,defaults[path])
 }
 w.eval(code)
 const $=id=>d.getElementById(id)
 return {dom,w,d,$,calls,routes,login:async()=>{$('username').value='fixture-admin';$('password').value='fixture-only';await $('connect').onclick()},tab:async name=>{await d.querySelector('[data-tab="'+name+'"]').onclick()},visible:()=>!$('workspace').classList.contains('hidden')}
}
test('default workbench uses aggregates only, loads sensitive legacy review tabs only when selected',async()=>{
 const f=fixture();try{
  await f.login();assert.equal(f.visible(),true);assert.equal(f.$('panelTitle').textContent,'运营总览')
  assert.match(f.$('overview').textContent,/当前账户记录/);assert.match(f.$('overview').textContent,/已发布学社文章/)
  assert.deepEqual(f.calls.map(x=>x.path).sort(),['/api/v1/admin/pilot-summary','/api/v1/admin/login','/api/v1/admin/operations','/api/v1/admin/metrics/pmf','/api/v1/miniapp/readiness','/health'].sort())
  await f.tab('users');assert.match(f.$('userList').textContent,/fake-ref/);assert.match(f.$('userList').textContent,/最近启动/)
  f.$('userStage').value='progressed';await f.$('userSearch').onclick();assert.match(f.calls.at(-1).query,/stage=progressed/)
  await f.tab('experts');assert.equal(f.calls.at(-1).path,'/api/v1/admin/expert-applications')
  await f.tab('articles');assert.equal(f.calls.at(-1).path,'/api/v1/admin/articles')
  await f.tab('notifications');assert.deepEqual(f.calls.slice(-2).map(x=>x.path).sort(),['/api/v1/admin/developer-notifications','/api/v1/admin/expert-bookings'].sort())
 }finally{f.dom.window.close()}
})
test('partial overview and regular 503 do not log out; explicit auth expiry clears all panels',async()=>{
 const f=fixture();try{
  f.routes.set('/api/v1/admin/metrics/pmf',()=>response(503,{detail:'temporarily unavailable'}))
  await f.login();assert.equal(f.visible(),true);assert.match(f.$('notice').textContent,/部分统计暂不可用/);assert.match(f.$('overview').textContent,/当前账户记录/)
  f.routes.set('/api/v1/admin/users/overview',()=>response(503,{detail:'用户运营数据暂不可用'}))
  await f.tab('users');assert.equal(f.visible(),true);assert.match(f.$('userList').textContent,/暂不可用/)
  f.routes.delete('/api/v1/admin/users/overview');await f.$('refresh').onclick();assert.match(f.$('userList').textContent,/fake-ref/)
  f.routes.set('/api/v1/admin/users/overview',()=>response(403,{detail:'管理员凭证无效'}))
  await f.$('refresh').onclick();assert.equal(f.visible(),false);assert.equal(f.$('userList').textContent,'');assert.equal(f.$('expertCount').textContent,'—');assert.match(f.$('notice').textContent,/登录会话失效/)
 }finally{f.dom.window.close()}
})
test('late account page response after logout cannot reappear or invalidate a new session',async()=>{
 const f=fixture();try{
  await f.login();let release
  f.routes.set('/api/v1/admin/users/overview',()=>new Promise(r=>release=r))
  const stale=f.tab('users');await Promise.resolve()
  f.$('disconnect').onclick();assert.equal(f.visible(),false);assert.equal(f.$('userList').textContent,'')
  await f.login();assert.equal(f.visible(),true)
  release(response(403,{detail:'管理员凭证无效'}));await stale
  assert.equal(f.visible(),true);assert.equal(f.$('userList').textContent,'');assert.equal(f.$('panelTitle').textContent,'运营总览')
 }finally{f.dom.window.close()}
})

test('pilot funnel shows only measured conversions, with unavailable sources separated', async()=>{
 const f=fixture()
 try{
  const empty={entered:0,started:0,completed:0,saved:0,feedback:0,rate:null}
  const total={...empty,entered:2,started:1,completed:1,rate:.5}
  const pilot={day:'2026-12-29',total,today:total,channels:{xhs:total,unknown:empty,wechat:empty,referral:empty,woshipm:empty},
    first_task:{job_recommendation:1,jd_resume:0,interview:0},recommendations_7d:{met:1,partial:0,failed:0,no_results:2,unknown:0}}
  f.routes.set('/api/v1/admin/operations',()=>response(200,{...summary,pilot}))
  await f.login()
  const content=f.$('overview').textContent
  assert.match(content,/小红书1 \/ 2/);assert.match(content,/转化 50%/);assert.match(content,/未知渠道暂无样本/)
  assert.match(content,/空结果 2/);assert.match(content,/真实试用者需另行确认/)
 }finally{f.dom.window.close()}
})
test('saved reader shows counters without operator controls, then clears them on logout',async()=>{
 const f=fixture(),path='/api/v1/admin/pilot-summary'
 try{
  const empty={entered:0,started:0,completed:0,feedback:0,saved:0,rate:null}
  const pilot={day:'2026-12-29',total:empty,today:empty,channels:{},recommendations_7d:{},first_task:{}}
  f.routes.set(path,(u,opts)=>response(200,{pilot,expires_at:2000000000}))
  await f.$('retryPilot').onclick()
  assert.match(f.$('pilotReader').textContent,/正式版试用路径/)
  assert.equal(f.visible(),false)
  assert.equal(f.$('pilotReader').querySelector('button'),null)
  assert.deepEqual(f.calls.map(x=>x.path),[path,path])
  await f.$('forgetPilot').onclick()
  assert.equal(f.$('pilotReader').textContent,'')
  assert.equal(f.calls.at(-1).method,'DELETE')
  f.$('rememberPilot').checked=true
  await f.login()
  const calls=f.calls.filter(c=>c.path===path)
  assert.equal(calls.at(-2).method,'POST')
  assert.ok(calls.at(-2).token)
  assert.equal(calls.at(-1).token,undefined)
  assert.equal(f.visible(),true)
  await f.$('disconnect').onclick()
  assert.equal(f.calls.at(-1).method,'DELETE')
  assert.equal(f.visible(),false)
 }finally{f.dom.window.close()}
})

test('article form previews safely, keeps legacy content on partial edit and protects stale revisions',async()=>{
 const f=fixture()
 try{
  const row={...JSON.parse(readFileSync(new URL('./articles_seed.json',import.meta.url),'utf8'))[0],revision:4,updated_at:'2026-12-28T09:00:00Z'}
  let written
  f.routes.set('/api/v1/admin/articles',()=>response(200,{articles:[row]}))
  f.routes.set('/api/v1/admin/articles/'+row.id,(_,opts)=>{written=JSON.parse(opts.body);return response(409,{detail:'revision 已更新'})})
  await f.login();await f.tab('articles')
  const dialog=f.$('articleEditor')
  dialog.showModal=()=>{dialog.open=true};dialog.close=()=>{dialog.open=false}
  assert.equal(f.$('articleImport').closest('details').open,false)
  f.$('articleList').querySelector('button').click()
  const title=dialog.querySelector('input')
  title.value='<img src=x>新标题'
  dialog.querySelector('footer button').click()
  assert.equal(dialog.querySelector('.articleProof h2').textContent,title.value)
  assert.equal(dialog.querySelector('img'),null)
  await dialog.querySelector('footer .primary').onclick()
  const {revision,updated_at,...original}=row
  assert.deepEqual(written,{expected_revision:4,article:{...original,title:title.value}})
  assert.match(dialog.textContent,/其他人修改/)
  assert.ok(dialog.open)
 }finally{f.dom.window.close()}
})

test('expert listing stays separate from applications, filtered by legal name and cleared on logout',async()=>{
 const f=fixture()
 try{
  const path='/api/v1/admin/experts'
  const item={name:'Example',legal_name:'合成姓名',listed:true,revision:5,id:'fixture'}
  f.routes.set(path,()=>response(200,{experts:[item,{...item,id:'other',legal_name:'无关'}]}))
  let written
  f.routes.set(path+'/fixture/listing',(_,opts)=>{written=JSON.parse(opts.body);return response(200,{listed:false,revision:6})})
  await f.login();await f.tab('directory')
  const root=f.$('directory'),search=root.querySelector('input')
  search.value='合成';search.oninput()
  assert.equal(root.querySelectorAll('article').length,1)
  await root.querySelector('button').onclick()
  assert.deepEqual(written,{listed:false,expected_revision:5})
  assert.equal(root.querySelector('button').textContent,'上架')
  await f.$('disconnect').onclick()
  assert.equal(root.textContent,'')
 }finally{f.dom.window.close()}
})
