import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import ts from 'typescript'
import { create } from 'zustand'

function compile(path, imports = {}) {
  const {outputText} = ts.transpileModule(readFileSync('src/' + path, 'utf8'), {
    fileName: path, compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React},
  })
  const out = {}
  new Function('exports', 'require', outputText)(out, key => imports[key])
  return out
}
const helpers = compile('utils/job-search.ts')
const job = title => ({title, company: '示例', location: '南京', url: 'https://example.com/1', verified_source: true})
const noop = () => {}
const el = React.createElement

// Keep React state, effects, event handlers and the actual pages. Substitute only
// the mini-program host components, network and navigation in this local test.
async function mount(t, page, {options = {}, search, apiRequest, setClipboardData, showToast = noop, switchTab, usePincoStore} = {}) {
  const dom = new JSDOM('<main></main>')
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.querySelector('main')
  const root = createRoot(container)
  t.after(async () => { await act(() => root.unmount()); dom.window.close() })
  const calls = []
  const state = {userProfile: {user_id: 'test'}}
  const components = {
    View: ({children, onClick, id}) => el('div', {onClick, id}, children),
    Text: ({children, onClick}) => el('span', {onClick}, children),
    ScrollView: ({children, scrollIntoView}) => el('section', {'data-to':scrollIntoView}, children),
    Textarea: ({value, onInput}) => el('textarea', {value, readOnly: true, onInput: e => onInput({detail: {value:e.target.value}})}),
    Picker: ({range, value, onChange}) => el('select', {value, onChange: e => onChange({detail: {value:e.target.value}})},
      range.map((label,i) => el('option', {key:i, value:i}, label))),
  }
  const Page = compile('pages/' + page + '/index.tsx', {
    react: {...React, default:React}, './index.module.scss': {default:{}}, '@tarojs/components': components,
    '@tarojs/taro': {default:{navigateTo: opt => calls.push(opt.url), nextTick: fn => fn(), showToast, setClipboardData, switchTab},
      useLoad: fn => React.useEffect(() => {fn(options)}, []), usePullDownRefresh: noop, useDidShow: noop},
    '@/store/usePincoStore': {usePincoStore: usePincoStore || Object.assign(fn => fn(state), {getState:() => state})},
    '@/hooks/usePageAnalytics': {usePageAnalytics:noop}, '@/utils/job-search': helpers,
    '@/services/pinco': {searchJobsByPlatform: search}, '@/services/api': {apiRequest, getJobSearchErrorTrace: () => undefined},
  }).default
  await act(async () => root.render(el(Page)))
  return {calls, container, text: () => container.textContent,
    leave: () => act(async () => root.render(null)),
    click: async (label, index = 0) => {
      const target = [...container.querySelectorAll('span')].filter(s => s.textContent === label)[index]
      assert.ok(target, label)
      await act(async () => target.click())
    },
    pick: async (n, label) => {
      const picker = container.querySelectorAll('select')[n]
      const option = [...picker.options].find(o => o.textContent === label)
      assert.ok(option, label)
      await act(async () => {
        picker.value = option.value
        picker.dispatchEvent(new window.Event('change', {bubbles:true}))
      })
    },
  }
}

test('workspace retries failed load, keeps multiple targets, navigates only on request', async t => {
  let fail = true
  const page = await mount(t, 'career', {apiRequest: async path => {
    if (fail) throw Error('offline')
    if (path.includes('briefing')) return {roles:['AI产品经理','AI研发'], cities:'上海、南京', sample_size:0,
      candidates:[], examples:[], signals:[], progress:{}, empty_reason:'no_details'}
    return {career_profile:{target_roles:[], cities:[], strengths:[]}, evidence:[], jobs:[], agent_tasks:[],
      interview_sessions:[], resume_analyses:[], capability_radar:{dimensions:[]}}
  }})
  assert.match(page.text(), /工作台同步失败/)
  fail = false
  await page.click('工作台同步失败，点此重试')
  assert.match(page.text(), /没有可核验/)
  await page.pick(0, 'AI研发')
  await page.pick(1, '南京')
  assert.deepEqual(page.calls, [])
  await page.click('补搜公开岗位 · 南京 AI研发')
  assert.equal(decodeURIComponent(page.calls[0]), '/pages/job-search/index?q=AI研发&city=南京&refresh=1')
  await page.click('粘贴已有 JD')
  assert.equal(page.container.querySelector('section').dataset.to, 'coaching')
  await page.click('调整求职条件')
  assert.equal(page.container.querySelector('section').dataset.to, 'profile')
})

test('first request respects deep link, slower stale results and edited keywords cannot overwrite a new city', async t => {
  const requests = []
  const page = await mount(t, 'job-search', {options:{q:encodeURIComponent('AI研发'), city:encodeURIComponent('南京'), refresh:'1'},
    search: payload => new Promise(resolve => requests.push({payload, resolve}))})
  assert.equal(requests.length, 1)
  assert.equal(requests[0].payload.city, '南京')
  assert.equal(requests[0].payload.query, 'AI研发')
  assert.equal(requests[0].payload.refresh, true)
  assert.equal(requests[0].payload.user_id, 'test')
  await page.pick(0, '深圳')
  assert.equal(requests[1].payload.city, '深圳')
  await act(async () => requests[1].resolve({jobs:[job('新结果'), {...job('无来源'), verified_source:false}]}))
  await act(async () => requests[0].resolve({jobs:[job('过时结果')]}))
  assert.match(page.text(), /新结果/)
  assert.doesNotMatch(page.text(), /过时结果|无来源/)
  await page.pick(1, '3 年')
  assert.equal(requests[2].payload.years_experience, 3)
  await act(async () => {
    const input = page.container.querySelector('textarea')
    input.value = '新关键词'
    input.dispatchEvent(new window.Event('input', {bubbles:true}))
  })
  await act(async () => requests[2].resolve({jobs:[job('过时结果')]}))
  await page.pick(0, '南京')
  assert.equal(requests.length, 3)
  assert.doesNotMatch(page.text(), /过时结果/)
  await page.click('搜索')
  assert.equal(requests[3].payload.query, '新关键词')
})

test('retry distinguishes offline requests, provider outage and genuine empty responses', async t => {
  let n = 0
  const page = await mount(t, 'job-search', {options:{q:'AI运营'}, search:async () => {
    if (++n === 1) throw Error('offline')
    return {jobs:[], query_analysis:{providers:[{provider:'daily_index',ok:true},{provider:'liepin',ok:n>2}]}}
  }})
  assert.match(page.text(), /搜索请求失败/)
  assert.doesNotMatch(page.text(), /暂未找到/)
  await page.click('重新搜索')
  assert.match(page.text(), /公开搜索暂不可用/)
  await page.click('重新搜索')
  assert.match(page.text(), /暂未找到符合条件/)
  assert.doesNotMatch(page.text(), /失败|暂不可用/)
})

test('old responses, partial outages, filtered results and malformed encoded queries', () => {
  assert.match(helpers.emptyBriefText({}), /暂时没有/)
  assert.match(helpers.emptyBriefText({empty_reason:'saved'}), /都已保存/)
  assert.match(helpers.searchFeedback({providers:[{ok:true},{ok:false}]}, true), /部分来源/)
  assert.match(helpers.searchFeedback({index_experience_filtered:2}, false), /年限/)
  assert.equal(helpers.routeValue('增长100%'), '增长100%')
})

test('copy waits for clipboard, keeps search state after failure and retries the selected link', async t => {
  const target = {...job('第二个岗位'), url:'https://example.com/2?source=search'}
  const writes = []
  const toasts = []
  const page = await mount(t, 'job-search', {
    options: {q:'AI产品', city:'南京', refresh:'1'},
    search: async () => ({jobs:[job('第一个岗位'), target]}),
    setClipboardData: ({data}) => new Promise((resolve, reject) => writes.push({data, resolve, reject})),
    showToast: toast => toasts.push(toast),
  })
  await page.click('复制链接', 1)
  assert.equal(writes[0].data, target.url)
  assert.deepEqual(toasts, [])
  await act(async () => writes[0].reject(Error('denied')))
  assert.deepEqual(toasts, [{title:'复制失败，请再点一次复制链接', icon:'none'}])
  assert.equal(page.container.querySelector('select').selectedOptions[0].textContent, '南京')
  assert.match(page.text(), /第二个岗位/)
  assert.equal(page.container.querySelector('textarea').value, 'AI产品')
  await page.click('复制链接', 1)
  assert.equal(writes[1].data, target.url)
  await act(async () => writes[1].resolve({errMsg:'setClipboardData:ok'}))
  assert.equal(toasts.length, 1, 'WeChat handles success feedback')
})

const practice = '围绕这个岗位练10分钟'
const repeat = '再练10分钟'
const opening = '正在打开会话…'
const startPath = '/api/v1/interview/practice/start'
const syncPath = '/api/v1/conversations/sync'

async function practicePage(t, {throwOnSwitch = false, failStart = false} = {}) {
  const tabs = [], writes = [], toasts = []
  const jobs = ['甲', '乙'].map(id => ({id, company:id+'公司', title:id+'岗位', jd_text:id+'职责', status:'saved'}))
  const interview_sessions = ['甲', '已删除'].map(id => ({
    id, position:id+'复练', job_id:id, status:'completed', report:{overall_score:80},
  }))
  const apiRequest = async (path, method, data) => {
    if (path.includes('/workspace/briefing')) return {roles:[], progress:{}}
    if (path.includes('/workspace?')) return {career_profile:{target_roles:[], cities:[], strengths:[]},
      evidence:[], resume_analyses:[], jobs, interview_sessions}
    writes.push({path, data})
    if (path === startPath && failStart) throw Error('offline')
    return {session_id:'practice', total_questions:1, question:'测试问题'}
  }
  const {usePincoStore: store} = compile('store/usePincoStore.ts', {
    zustand:{create}, '@tarojs/taro':{default:{getStorageSync:noop, setStorageSync:noop}},
    '@/services/api':{apiRequest, setApiSessionRecoveryHandler:noop},
    '@/utils/wechat':{getMiniappRuntimeInfo:()=>({})}, '@/utils/format':{buildConversationTitle:()=> '会话'},
    '@/services/analytics':{trackProductEvent:noop},
  })
  store.setState({userProfile:{user_id:'test'}, conversationHistory:[{id:'old'}],
    composerDrafts:{[store.getState().conversationId]:{value:'未发草稿'}}})
  const before = store.getState()
  const page = await mount(t, 'career', {
    apiRequest, usePincoStore:store, showToast:({title})=>toasts.push(title),
    switchTab:({url})=>{
      if (throwOnSwitch) { throwOnSwitch = false; throw Error('unavailable') }
      return new Promise((resolve,reject)=>tabs.push({url,resolve,reject}))
    },
  })
  return { ...page, jobs, tabs, writes, toasts, store, before }
}

test('practice locks both entries immediately and starts once after success even if career has unloaded', async t => {
  const page = await practicePage(t)
  const scenarios = []
  t.after(page.store.subscribe((current, previous) => {
    if (current.conversationMeta !== previous.conversationMeta) scenarios.push(current.conversationMeta.scenario)
  }))
  const buttons = label => [...page.container.querySelectorAll('span')].filter(s => s.textContent === label)
  const [a,b] = buttons(practice)
  const [other] = buttons(repeat)
  await act(async () => { b.click(); b.click(); a.click(); other.click() })
  assert.deepEqual(page.tabs.map(tab=>tab.url), ['/pages/conversation/index'])
  assert.equal(b.textContent, opening)
  await page.click(repeat)
  assert.equal(page.tabs.length, 1)
  assert.deepEqual(page.writes, [])
  assert.equal(page.store.getState(), page.before)
  page.jobs[1].jd_text = '后改的职责'
  await page.leave()
  await act(async () => page.tabs[0].resolve())
  assert.deepEqual(page.writes.map(w=>w.path), [startPath,syncPath])
  const {position, company, job_id, jd_text, duration_minutes} = page.writes[0].data
  assert.deepEqual([position, company, job_id, jd_text, duration_minutes], ['乙岗位','乙公司','乙','乙职责',10])
  assert.deepEqual(scenarios, ['interview'])
  assert.equal(page.store.getState().conversationMeta.scenario, 'interview')
  assert.deepEqual(page.store.getState().composerDrafts, page.before.composerDrafts)
})

for (const throwOnSwitch of [true,false]) {
  test('practice preserves conversation and supports explicit retry after ' + (throwOnSwitch ? 'throw' : 'rejection'), async t => {
    const page = await practicePage(t, {throwOnSwitch})
    await page.click(repeat)
    if (!throwOnSwitch) {
      assert.match(page.text(), /正在打开会话…/)
      await act(async () => page.tabs[0].reject(Error('unavailable')))
    }
    assert.deepEqual(page.writes, [])
    assert.equal(page.store.getState(), page.before)
    assert.deepEqual(page.toasts, ['没能打开会话，请再点一次'])
    assert.doesNotMatch(page.text(), /正在打开会话…/)
    await page.click(repeat)
    await act(async () => page.tabs.at(-1).resolve())
    assert.deepEqual(page.writes.map(w=>w.path), [startPath,syncPath])
    const {position, company, job_id, jd_text, duration_minutes} = page.writes[0].data
    assert.deepEqual([position, company, job_id, jd_text, duration_minutes], ['甲复练','甲公司','甲','甲职责',10])
  })
}

test('unlinked practice keeps the conversation retry action on service failure', async t => {
  const page = await practicePage(t, {failStart:true})
  const errors = t.mock.method(console, 'error', noop)
  await page.click(repeat, 1)
  assert.deepEqual(page.writes, [])
  await act(async () => page.tabs[0].resolve())
  assert.deepEqual(page.writes.map(w=>w.path), [startPath,syncPath])
  const {position, company, job_id, jd_text, duration_minutes} = page.writes[0].data
  assert.deepEqual([position, company, job_id, jd_text, duration_minutes], ['已删除复练','',undefined,undefined,10])
  assert.deepEqual(page.toasts, [])
  assert.deepEqual(errors.mock.calls.map(call => call.arguments[1]?.message), ['offline'])
  const [action] = page.store.getState().messages.at(-1).quickActions
  assert.deepEqual([action.label, action.kind, action.position], ['重新开始面试','retry_interview','已删除复练'])
})

for (const change of [{isSending:true}, {userProfile:{user_id:'other'}}]) {
  test('practice stops if ' + (change.isSending ? 'busy' : 'identity changes') + ' during navigation', async t => {
    const page = await practicePage(t)
    await page.click(practice)
    await act(async () => page.store.setState(change))
    await act(async () => page.tabs[0].resolve())
    assert.deepEqual(page.writes, [])
    assert.equal(page.store.getState().conversationMeta, page.before.conversationMeta)
    assert.equal(page.toasts.length, 1)
  })
}

test('practice stays on career while the conversation is busy', async t => {
  const page = await practicePage(t)
  await act(async () => page.store.setState({isSending:true}))
  await page.click(practice)
  assert.equal(page.tabs.length, 0)
  assert.equal(page.toasts.length, 1)
  assert.deepEqual(page.writes, [])
})

for (const fail of [false, true]) {
  test('pending JD is submitted once and leaves the other job editable on ' + (fail ? 'failure' : 'success'), async t => {
    const writes = []
    const jobs = ['甲','乙'].map(id => ({id, company:id, title:'产品', status:'saved'}))
    const page = await mount(t, 'career', {apiRequest: async (path,method,data) => {
      if (path.includes('/briefing')) return {roles:[], progress:{}}
      if (method !== 'PUT') return {jobs, career_profile:{target_roles:[], cities:[], strengths:[]},
        evidence:[], interview_sessions:[], resume_analyses:[]}
      return new Promise((resolve,reject)=>writes.push({path,data,reject,resolve}))
    }})
    const editor = () => [...page.container.querySelectorAll('textarea')].at(-1)
    const enter = value => act(async () => {
      editor().value = value
      editor().dispatchEvent(new window.Event('input',{bubbles:true}))
    })
    await page.click('补充完整 JD')
    await page.click('确认原文')
    assert.equal(writes.length,0)
    await enter('甲的原文')
    const confirm = [...page.container.querySelectorAll('span')].find(el => el.textContent === '确认原文')
    await act(async () => { confirm.click(); confirm.click() })
    assert.equal(writes.length,1)
    assert.equal(writes[0].data.jd_text,'甲的原文')
    assert.match(writes[0].path,/甲\/jd$/)
    await page.click('补充完整 JD')
    await enter('乙的草稿')
    await act(async () => fail ? writes[0].reject(Error('断网')) :
      writes[0].resolve({job:{...jobs[0],jd_text:'甲的原文'}}))
    assert.equal(editor().value,'乙的草稿')
    if (fail) {
      await page.click('补充完整 JD')
      assert.equal(editor().value,'甲的原文')
      await page.click('确认原文')
      assert.equal(writes[1].data.jd_text,'甲的原文')
      await page.click('补充完整 JD')
      assert.equal(editor().value,'乙的草稿')
    }
    await page.click('确认原文')
    assert.match(writes.at(-1).path,/乙\/jd$/)
    assert.equal(writes.at(-1).data.jd_text,'乙的草稿')
  })
}

test('manual JD link waits for the workspace, opens coaching once and does not save a job', async t => {
  const req = []
  const page = await mount(t, 'career', {options:{entry:'manual-jd'}, apiRequest: async (path, method) => {
    req.push(method || 'GET')
    if (path.includes('briefing')) return {roles:[], cities:'', sample_size:0,
      candidates:[], examples:[], signals:[], progress:{}, empty_reason:'no_details'}
    return {career_profile:{target_roles:[], cities:[], strengths:[]}, evidence:[], jobs:[], agent_tasks:[],
      interview_sessions:[], resume_analyses:[], capability_radar:{dimensions:[]}}
  }})
  assert.equal(page.container.querySelector('section').dataset.to, 'coaching')
  assert.ok(req.every(m => m === 'GET'))
  await page.click('设置方向、城市和经验 →')
  assert.equal(page.container.querySelector('section').dataset.to, 'profile')
})
