import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import classnames from 'classnames'

const src = file => readFileSync(new URL(file, import.meta.url), 'utf8')
const transpile = (source, jsx = false) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
    ...(jsx ? {jsx:ts.JsxEmit.React} : {}) }
}).outputText
const apiCode=transpile(src('./src/services/api.ts'))
function apiFixture(transport,nextId) {
  const calls=[], httpCalls=[]
  let recoveries=0
  const response=async req=>{
    calls.push(req)
    return calls.length===1 ? {statusCode:401,data:{detail:'expired'}} : {statusCode:200,data:{ok:true}}
  }
  const taro={request:async req=>{httpCalls.push(req);return response(req)}}
  const exports={}
  const context={exports,require:id=>{assert.equal(id,'@tarojs/taro');return taro},
    console:{info(){},warn(){},error(){}},setTimeout,clearTimeout,
    process:{env:{TARO_ENV:transport==='cloud'?'weapp':'h5'}}}
  if(transport==='cloud') context.wx={cloud:{callContainer:response}}
  vm.runInNewContext(apiCode,context)
  exports.setApiSessionRecoveryHandler(async()=>{
    recoveries++
    if (nextId===null) throw new Error('synthetic offline')
    exports.setApiSessionToken('synthetic-token')
    return {previousUserId:'A',userId:nextId}
  })
  return {api:exports.apiRequest,calls,httpCalls,recoveries:()=>recoveries}
}
for(const transport of ['cloud','http']) for(const method of ['GET','POST']) {
  test(`${transport} bound ${method} stops when account changes`,async()=>{
    const h=apiFixture(transport,'B')
    const path=method==='GET'?'/api/v1/pilot/feedback?user_id=A':'/api/v1/pilot/feedback'
    const data=method==='POST'?{user_id:'A',most_helpful:'synthetic-A'}:undefined
    await assert.rejects(h.api(path,method,data,{identityBoundUserId:'A'}),/账号已变化/)
    assert.equal(h.calls.length,1)
    assert.equal(h.recoveries(),1)
    if(transport==='cloud') assert.equal(h.httpCalls.length,0)
  })
  test(`${transport} bound ${method} retries same account once`,async()=>{
    const h=apiFixture(transport,'A')
    const path=method==='GET'?'/api/v1/pilot/feedback?user_id=A':'/api/v1/pilot/feedback'
    const data=method==='POST'?{user_id:'A',most_helpful:'synthetic-A'}:undefined
    assert.equal((await h.api(path,method,data,{identityBoundUserId:'A'})).ok,true)
    assert.equal(h.calls.length,2)
    assert.equal(h.recoveries(),1)
    assert.equal(h.calls[0].path||h.calls[0].url,h.calls[1].path||h.calls[1].url)
    assert.equal(JSON.stringify(h.calls[0].data),JSON.stringify(h.calls[1].data))
  })
  test(`${transport} bound ${method} recovery failure does not retry`,async()=>{
    const h=apiFixture(transport,null)
    const path=method==='GET'?'/api/v1/pilot/feedback?user_id=A':'/api/v1/pilot/feedback'
    const data=method==='POST'?{user_id:'A',most_helpful:'synthetic-A'}:undefined
    await assert.rejects(h.api(path,method,data,{identityBoundUserId:'A'}),/身份恢复失败/)
    assert.equal(h.calls.length,1)
    if(transport==='cloud') assert.equal(h.httpCalls.length,0)
  })
}

const mineCode=transpile(src('./src/pages/mine/index.tsx'),true)
function mineFixture() {
  const slots=[],effects=[],gets=[],posts=[],toasts=[]
  let cursor=0,tree
  const store={userProfile:{user_id:'A'},bookings:[],notifications:[],jobProgress:[],careerReminders:[],todayTasks:[],membership:null,bootstrap:async()=>{store.userProfile={user_id:'B'}}}
  const useStore=selector=>selector(store)
  useStore.getState=()=>store
  const react={
    createElement:(type,props,...children)=>({type,props:props||{},children:children.flat(Infinity)}),
    useState:init=>{const i=cursor++;if(!slots[i]) slots[i]={value:typeof init==='function'?init():init};
      return [slots[i].value,value=>{slots[i].value=typeof value==='function'?value(slots[i].value):value}]},
    useRef:init=>{const i=cursor++;return slots[i]||(slots[i]={current:init})},
    useEffect:(fn,deps)=>{const i=cursor++;const old=slots[i];if(!old||deps.some((v,j)=>v!==old.deps[j]))
      effects.push(()=>{old?.cleanup?.();slots[i]={deps,cleanup:fn()}})}
  }
  const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject}}
  const taro={useDidShow(){},usePullDownRefresh(){},useShareAppMessage(){},showToast:value=>toasts.push(value)}
  const modules={react,'@tarojs/components':{Text:'Text',View:'View',Textarea:'Textarea',Switch:'Switch',Picker:'Picker'},
    '@tarojs/taro':taro,classnames:(...parts)=>parts.filter(Boolean).join(' '),
    './index.module.scss':new Proxy({}, {get:(_,key)=>key==='__esModule'?undefined:String(key)}),
    '@/store/usePincoStore':{usePincoStore:useStore},'@/hooks/usePageAnalytics':{usePageAnalytics(){}},
    '@/services/pinco':{},'@/services/api':{apiRequest:(path,method,data,options)=>{
      if(!path.startsWith('/api/v1/pilot/feedback'))return Promise.resolve({})
      const request={path,method,data,options,...deferred()}
      ;(method==='POST'?posts:gets).push(request);return request.promise
    }}}
  const exports={}
  vm.runInNewContext(mineCode,{exports,require:id=>{assert.ok(id in modules,id);return modules[id]},console:{warn(){},error(){}}})
  const render=()=>{cursor=0;tree=exports.default();while(effects.length) effects.shift()();return tree}
  const all=(node,pred)=>{if(!node||typeof node!=='object')return [];return [...(pred(node)?[node]:[]),...(node.children||[]).flatMap(c=>all(c,pred))]}
  const byClass=cl=>all(tree,n=>String(n.props?.className||'').split(' ').includes(cl))
  const input=()=>byClass('pilotInput')[0]
  const submit=()=>byClass('pilotSubmit')[0].props.onClick()
  const score=()=>byClass('pilotScore')
  const fill=text=>{
    score()[3].props.onClick();score()[8].props.onClick();all(tree,n=>n.props?.key==='yes')[0].props.onClick()
    input().props.onInput({detail:{value:text}});render()
  }
  render()
  return{render,gets,posts,toasts,fill,input,submit,byClass,
    setUser:id=>{store.userProfile=id?{user_id:id}:null;render()},
    edit:text=>{input().props.onInput({detail:{value:text}});render()}}
}
const savedA={feedback:{professional_value_score:1,emotional_value_score:2,return_intent:'no',most_helpful:'old-A',biggest_blocker:'A-private'}}
const settled=async h=>{await Promise.resolve();await Promise.resolve();h.render()}
test('actual MinePage late GET never overwrites new answers or marks them saved',async()=>{
 const h=mineFixture();h.fill('new-A')
 assert.equal(h.gets[0].options.identityBoundUserId,'A')
 h.gets[0].resolve(savedA);await settled(h)
 assert.equal(h.input().props.value,'new-A')
 assert.equal(h.byClass('pilotSaved').length,0)
})
test('actual MinePage account switch immediately clears and ignores previous feedback',async()=>{
 const h=mineFixture()
 h.fill('A-private')
 h.setUser('B')
 assert.equal(h.input().props.value,'')
 h.gets[1].resolve({feedback:null});h.gets[0].resolve(savedA);await settled(h)
 assert.equal(h.input().props.value,'')
 assert.equal(h.byClass('pilotSaved').length,0)
})
test('actual MinePage normal GET and same-account double click submit once',async()=>{
 const h=mineFixture()
 h.gets[0].resolve(savedA);await settled(h)
 assert.equal(h.input().props.value,'old-A')
 assert.equal(h.byClass('pilotSaved').length,1)
 h.fill('new-A')
 const p1=h.submit(),p2=h.submit()
 assert.equal(h.posts.length,1)
 assert.equal(h.posts[0].data.most_helpful,'new-A')
 assert.equal(h.posts[0].options.identityBoundUserId,'A')
 h.posts[0].resolve({});await Promise.all([p1,p2]);h.render()
 assert.equal(h.byClass('pilotSaved').length,1)
})
test('actual MinePage editing after submit preserves new text and unsaved status',async()=>{
 const h=mineFixture();h.fill('submitted-A')
 const p=h.submit();h.edit('newer-A')
 h.posts[0].resolve({});await p;h.render()
 assert.equal(h.input().props.value,'newer-A')
 assert.equal(h.byClass('pilotSaved').length,0)
})
test('actual MinePage late submit cannot change new identity; failure keeps current draft',async()=>{
 const h=mineFixture();h.fill('submitted-A')
 const old=h.submit();h.setUser('B');h.fill('draft-B')
 h.posts[0].resolve({});await old;h.render()
 assert.equal(h.input().props.value,'draft-B')
 assert.equal(h.byClass('pilotSaved').length,0)
 const fresh=h.submit();assert.equal(h.posts[1].data.user_id,'B')
 h.posts[1].reject(new Error('synthetic failed'));await fresh;h.render()
 assert.equal(h.input().props.value,'draft-B')
 assert.equal(h.byClass('pilotSaved').length,0)
 const retry=h.submit();h.posts[2].resolve({});await retry;h.render()
 assert.equal(h.byClass('pilotSaved').length,1)
})

test('actual MinePage old account completions do not release current submit lock',async()=>{
 const h=mineFixture();h.fill('private-A')
 const a=h.submit();h.setUser(null);assert.equal(h.input().props.value,'')
 h.setUser('B');assert.equal(h.input().props.value,'')
 h.gets[1].resolve({feedback:null});await settled(h);h.fill('new-B')
 const b=h.submit();assert.equal(h.posts[1].data.user_id,'B')
 h.gets[0].resolve(savedA);h.posts[0].resolve({});await a;await settled(h)
 assert.equal(h.input().props.value,'new-B')
 assert.equal(h.byClass('pilotSubmitDisabled').length,1)
 assert.equal(h.byClass('pilotSaved').length,0)
 h.posts[1].resolve({});await b;h.render()
 assert.equal(h.byClass('pilotSaved').length,1)
})
test('actual MinePage anonymous draft never submits under restored identity',async()=>{
 const h=mineFixture();h.setUser(null);h.fill('anonymous-draft')
 await h.submit();h.render()
 assert.equal(h.posts.length,0)
 assert.equal(h.input().props.value,'')
 assert.equal(h.gets.at(-1).options.identityBoundUserId,'B')
})


function jobTransportFixture(cloudMode=true,httpResult={statusCode:200,data:{jobs:[]}}){
  const calls=[],http=[],budgets=[],timers=[],logs=[];let resolveCloud,rejectCloud;
  const cloudPromise=new Promise((a,b)=>{resolveCloud=a;rejectCloud=b});const exports={}
  const taro={request:async req=>{http.push(req);if(httpResult instanceof Error)throw httpResult;return httpResult}}
  const context={exports,require:id=>{assert.equal(id,'@tarojs/taro');return taro},console:{info:(...x)=>logs.push(x),warn:(...x)=>logs.push(x),error:(...x)=>logs.push(x)},setTimeout:(fn,ms)=>{budgets.push(ms);timers.push(fn);return 1},clearTimeout(){},process:{env:{TARO_ENV:cloudMode?'weapp':'h5'}}}
  if(cloudMode)context.wx={cloud:{callContainer:req=>{calls.push(req);return cloudPromise}}}
  vm.runInNewContext(apiCode,context);return{api:exports.apiRequest,trace:exports.getJobSearchErrorTrace,logs,calls,http,budgets,timers,resolveCloud,rejectCloud}
}
const jobTransportPayload={query:'AI产品',city:'上海',years_experience:2,refresh:false}
test('job search uses one bounded cloud request with adequate cold start budget',async()=>{const h=jobTransportFixture();const p=h.api('/api/v1/jobs/search','POST',jobTransportPayload);assert.equal(h.calls.length,1);assert.deepEqual(h.budgets,[25000]);h.resolveCloud({statusCode:200,data:{jobs:[]}});assert.equal((await p).jobs.length,0);assert.equal(h.http.length,0)})
for(const result of ['network','503','deadline'])test('job search does not auto duplicate '+result+' request',async()=>{const h=jobTransportFixture();const p=h.api('/api/v1/jobs/search','POST',jobTransportPayload);const checked=assert.rejects(p);if(result==='network')h.rejectCloud(Error('network timeout'));else if(result==='deadline')h.timers[0]();else h.resolveCloud({statusCode:503,data:{detail:'暂不可用'}});await checked;if(result==='deadline'){h.resolveCloud({statusCode:200,data:{jobs:[]}});await Promise.resolve()}assert.equal(h.calls.length,1);assert.equal(h.http.length,0)})
test('job search without cloud uses one ordinary bounded HTTP request',async()=>{const h=jobTransportFixture(false);await h.api('/api/v1/jobs/search','POST',jobTransportPayload);assert.equal(h.http.length,1);assert.equal(h.http[0].timeout,30000);assert.equal(h.calls.length,0);assert.equal(JSON.stringify(h.http[0].data),JSON.stringify(jobTransportPayload))})
test('job search preserves exact criteria on explicit session expiration and one recovery',async()=>{const h=apiFixture('cloud','A');const p=await h.api('/api/v1/jobs/search','POST',{...jobTransportPayload,user_id:'A'},{identityBoundUserId:'A'});assert.equal(p.ok,true);assert.equal(h.calls.length,2);assert.equal(h.recoveries(),1);assert.equal(h.httpCalls.length,0);assert.equal(JSON.stringify(h.calls[0].data),JSON.stringify(h.calls[1].data))})

async function supportFixture(t,{strict=false}={}) {
  const {JSDOM}=await import('jsdom');const dom=new JSDOM('<!doctype html><body></body>',{url:'https://example.test'})
  globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.IS_REACT_ACT_ENVIRONMENT=true
  if(!globalThis.navigator)Object.defineProperty(globalThis,'navigator',{value:dom.window.navigator,configurable:true})
  const {createRoot}=await import('react-dom/client');const act=React.act||(await import('react-dom/test-utils')).act
  const store={userProfile:{user_id:'synthetic-user'},bookings:[],notifications:[],jobProgress:[],careerReminders:[],todayTasks:[],membership:null,bootstrap:async()=>{}}
  const useStore=selector=>selector(store);useStore.getState=()=>store
  const gets=[],posts=[],toasts=[];const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject}}
  const base=tag=>({children,className,onClick,style})=>React.createElement(tag,{className,onClick,style},children)
  const components={Text:base('span'),View:base('div'),Textarea:()=>null,Picker:base('div'),Switch:({checked,onChange,disabled})=>React.createElement('button',{'data-checked':String(checked),disabled,onClick:()=>onChange({detail:{value:!checked}})},'switch')}
  const modules={react:React,'@tarojs/components':components,'@tarojs/taro':{useDidShow(){},usePullDownRefresh(){},useShareAppMessage(){},showToast:value=>toasts.push(value)},classnames,'./index.module.scss':new Proxy({}, {get:(_,key)=>key==='__esModule'?undefined:String(key)}),'@/store/usePincoStore':{usePincoStore:useStore},'@/hooks/usePageAnalytics':{usePageAnalytics(){}},'@/services/pinco':{},'@/services/api':{apiRequest:(path,method,data,options)=>{
    if(!path.startsWith('/api/v1/support/preferences'))return Promise.resolve({})
    const req={path,method,data,options,...deferred()};(method==='POST'?posts:gets).push(req);return req.promise
  }}}
  const exports={};vm.runInNewContext(mineCode,{exports,require:id=>{assert.ok(id in modules,id);return modules[id]},console:{warn(){},error(){}}})
  const el=document.createElement('div');document.body.append(el);const root=createRoot(el)
  const render=()=>act(async()=>root.render(strict?React.createElement(React.StrictMode,null,React.createElement(exports.default)):React.createElement(exports.default)))
  t.after(async()=>{await act(async()=>root.unmount());el.remove();dom.window.close()})
  await render()
  const card=()=>[...el.querySelectorAll('.card')].find(x=>x.querySelector('.cardTitle')?.textContent==='学姐怎样陪你')
  const modes=()=>[...card().querySelectorAll('.optionChip')].filter(x=>['先听我说','先接住，再行动','直接给行动','坦率点醒我'].includes(x.textContent))
  const switches=()=>[...card().querySelectorAll('button[data-checked]')]
  const confirmedLabel=label=>[...card().querySelectorAll('.settingRow')].find(row=>row.querySelector('.settingLabel')?.textContent===label)?.textContent
  const click=node=>act(async()=>{assert.ok(node);node.click()})
  return{gets,posts,toasts,card,modes,switches,confirmedLabel,click,settle:(req,value)=>act(async()=>req.resolve(value)),reject:(req,error)=>act(async()=>req.reject(error)),retry:()=>[...card().querySelectorAll('.optionChip')].find(x=>x.textContent==='重新读取陪伴偏好')}
}
const remoteSupport={mode:'direct',follow_up_enabled:false,memory_consent:true}
test('actual Mine support controls cannot post defaults before authoritative first GET',async t=>{
  const h=await supportFixture(t);await h.click(h.modes()[0]);assert.equal(h.posts.length,0);assert.equal(h.switches().length,0);assert.match(h.card().textContent,/同步陪伴偏好/)
  await h.settle(h.gets[0],remoteSupport);assert.equal(h.switches()[0].dataset.checked,'false');assert.equal(h.switches()[1].dataset.checked,'true');assert.match(h.modes()[3].className,/optionChipActive/)
  await h.click(h.modes()[0]);assert.equal(h.posts.length,1);assert.deepEqual(JSON.parse(JSON.stringify(h.posts[0].data)),{user_id:'synthetic-user',mode:'listen',follow_up_enabled:false,memory_consent:true});assert.equal(h.switches().length,0);assert.match(h.confirmedLabel('允许记住倾诉正文'),/上次确认：已开启/);assert.match(h.confirmedLabel('低落时隔天问候'),/上次确认：已关闭/);await h.click(h.modes()[2]);assert.equal(h.posts.length,1)
  await h.settle(h.posts[0],{...remoteSupport,mode:'listen'});assert.match(h.modes()[0].className,/optionChipActive/);assert.match(h.card().textContent,/已保存服务端确认/);assert.equal(h.switches()[1].disabled,false)
})
test('actual Mine first GET failure and malformed read block writes and allow retry',async t=>{
  const h=await supportFixture(t);await h.reject(h.gets[0],Error('offline'));assert.match(h.card().textContent,/暂未同步/);await h.click(h.modes()[2]);assert.equal(h.posts.length,0);await h.click(h.retry());assert.equal(h.gets.length,2);await h.settle(h.gets[1],{mode:'listen'});assert.equal(h.switches().length,0);await h.click(h.retry());await h.settle(h.gets[2],remoteSupport);assert.equal(h.switches()[1].dataset.checked,'true');assert.equal(h.switches()[1].disabled,false)
})
test('actual Mine lost write receipt shows previous confirmed memory, then rechecks server instead of claiming failed or saved',async t=>{
  const h=await supportFixture(t);await h.settle(h.gets[0],remoteSupport);await h.click(h.switches()[1]);assert.equal(h.posts.length,1);assert.equal(h.posts[0].data.memory_consent,false);assert.equal(h.switches().length,0);assert.match(h.confirmedLabel('允许记住倾诉正文'),/上次确认：已开启/);await h.reject(h.posts[0],Error('offline'))
  assert.equal(h.gets.length,2);assert.equal(h.switches().length,0);assert.match(h.confirmedLabel('允许记住倾诉正文'),/上次确认：已开启/);assert.match(h.card().textContent,/保存结果未确认/);assert.match(h.toasts.at(-1).title,/未确认/)
  await h.settle(h.gets[1],{...remoteSupport,memory_consent:false});assert.equal(h.switches()[1].dataset.checked,'false');assert.equal(h.switches()[1].disabled,false);assert.match(h.card().textContent,/已重新核对/);assert.equal(h.posts.length,1);assert.equal(h.toasts.some(x=>x.title==='陪伴偏好已保存'),false)
})
test('actual Mine failed recheck remains uncertain and disabled until actual successful retry',async t=>{
  const h=await supportFixture(t);await h.settle(h.gets[0],remoteSupport);await h.click(h.switches()[1]);await h.reject(h.posts[0],Error('offline'));await h.reject(h.gets[1],Error('offline'));assert.match(h.card().textContent,/仍未确认/);assert.equal(h.switches().length,0);assert.match(h.confirmedLabel('允许记住倾诉正文'),/上次确认：已开启/);await h.click(h.modes()[1]);assert.equal(h.posts.length,1);await h.click(h.retry());await h.settle(h.gets[2],remoteSupport);assert.equal(h.switches()[1].dataset.checked,'true');assert.equal(h.switches()[1].disabled,false)
})
test('actual Mine newer same-user StrictMode GET and successful write cannot be overwritten by old effect GET',async t=>{
  const h=await supportFixture(t,{strict:true});assert.equal(h.gets.length,2);await h.settle(h.gets[1],remoteSupport);await h.click(h.switches()[1]);await h.settle(h.posts[0],{...remoteSupport,memory_consent:false});assert.equal(h.switches()[1].dataset.checked,'false');await h.settle(h.gets[0],{mode:'listen',follow_up_enabled:true,memory_consent:true});assert.equal(h.switches()[0].dataset.checked,'false');assert.equal(h.switches()[1].dataset.checked,'false');assert.match(h.modes()[3].className,/optionChipActive/)
})


const traceHex='0123456789abcdef0123456789abcdef'
const privateResponseSentinel='SYNTHETIC_PRIVATE_ERROR_INPUT'
for(const cloud of [true,false])test(`job search ${cloud?'cloud':'http'} error log uses only validated response metadata`,async()=>{
  const response={statusCode:422,data:{detail:[{msg:privateResponseSentinel,input:privateResponseSentinel}]},header:{'X-PINCO-Search-Trace':traceHex,'X-Private':privateResponseSentinel},irrelevant:privateResponseSentinel}
  const h=jobTransportFixture(cloud,response);const p=h.api('/api/v1/jobs/search','POST',{...jobTransportPayload,query:privateResponseSentinel,user_id:privateResponseSentinel})
  const check=assert.rejects(p,error=>error.statusCode===422&&h.trace(error)===traceHex);if(cloud)h.resolveCloud(response);await check
  const logs=JSON.stringify(h.logs);assert.doesNotMatch(logs,new RegExp(privateResponseSentinel));assert.doesNotMatch(logs,/https?:|X-Private|X-PINCO-Search-Trace|user_id|query|callContainer failed|request failed/);assert.equal(h.logs.filter(x=>x[0]==='[JobSearch] response').length,1)
  const meta=h.logs.find(x=>x[0]==='[JobSearch] response')[1];assert.deepEqual(JSON.parse(JSON.stringify(meta)),{transport:cloud?'cloud':'http',status:422,trace_id:traceHex})
})
test('job search missing or malformed server trace never becomes an error reference',async()=>{
  for(const header of [{},{'X-Pinco-Search-Trace':privateResponseSentinel},{'X-Pinco-Search-Trace':traceHex+'\n'},{'x-pinco-search-trace':traceHex,'X-PINCO-SEARCH-TRACE':'f'.repeat(32)}]){
    const h=jobTransportFixture(true);const p=h.api('/api/v1/jobs/search','POST',jobTransportPayload);const check=assert.rejects(p,error=>error.statusCode===503&&h.trace(error)===undefined);h.resolveCloud({statusCode:503,header,data:{detail:privateResponseSentinel}});await check;assert.doesNotMatch(JSON.stringify(h.logs),new RegExp(privateResponseSentinel));assert.equal(h.logs.find(x=>x[0]==='[JobSearch] response')[1].trace_id,undefined)
  }
})
test('job search transport failure never logs error text or fabricates trace',async()=>{
 for(const cloud of [true,false]) {
   const failure=Error('timeout '+privateResponseSentinel);const h=jobTransportFixture(cloud,failure);const p=h.api('/api/v1/jobs/search','POST',jobTransportPayload);const check=assert.rejects(p,error=>h.trace(error)===undefined);if(cloud)h.rejectCloud(failure);await check;assert.doesNotMatch(JSON.stringify(h.logs),new RegExp(privateResponseSentinel));assert.equal(h.logs.some(x=>x[0]==='[JobSearch] transport_failure'),true);assert.equal(h.logs.some(x=>x[1]?.trace_id),false)
 }
})

test('launch attribution accepts only public channel tags and cannot block bootstrap', async () => {
  const code = transpile(src('./src/utils/session.ts'))
  const boot = async (query, envVersion = 'release') => {
    const out = {}
    const taro = {
      getStorageSync: () => 'device', login: async () => ({code:'fake'}),
      getAccountInfoSync: () => ({miniProgram:{envVersion}}),
      getLaunchOptionsSync: () => ({query})
    }
    vm.runInNewContext(code, {exports:out, require:()=>taro, process:{env:{TARO_ENV:'weapp'}}})
    return out.getBootstrapPayload()
  }
  assert.equal((await boot({pinco_src:'xhs'})).pinco_src, 'xhs')
  assert.equal((await boot({scene:'pinco_src%3Dwoshipm'})).pinco_src, 'woshipm')
  assert.equal((await boot({scene:'%E0'})).pinco_src, 'unknown')
  assert.equal((await boot({},'trial')).client_env, 'unknown')
  const payload = await boot({pinco_src:'private', phone:'private'})
  assert.equal(payload.client_env, 'release')
  assert.equal(JSON.stringify(payload).includes('private'), false)
})
