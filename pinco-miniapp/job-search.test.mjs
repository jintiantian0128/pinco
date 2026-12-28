import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import React from 'react'
import ts from 'typescript'

function compile(file, imports) {
  const source = readFileSync(new URL('./src/' + file, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
  })
  const exports = {}
  const noop = () => {}
  new Function('exports', 'require', 'console', outputText)(
    exports, name => imports[name], { error: noop, info: noop, warn: noop },
  )
  return exports
}

function mount({ deferSwitch = false } = {}) {
  const requests = []
  const navigations = []
  const matches = []
  const tabs = []
  let finishSwitch
  const hooks = []
  const effects = []
  let hookIndex = 0
  const noop = () => {}
  const taro = {
    default: {
      request: options => new Promise((resolve, reject) => requests.push({ ...options, resolve, reject })),
      navigateTo: options => navigations.push(options.url),
      switchTab: async options => { tabs.push(options.url); if (deferSwitch) return new Promise(resolve => { finishSwitch = resolve }) },
      showToast: noop,
    },
    useLoad: noop,
  }
  const api = compile('services/api.ts', { '@tarojs/taro': taro })
  const services = compile('services/pinco.ts', { '@/services/api': api })
  const page = compile('pages/job-search/index.tsx', {
    react: {
      default: React,
      useState(initial) {
        const index = hookIndex++
        if (!(index in hooks)) hooks[index] = initial
        return [hooks[index], next => { hooks[index] = next }]
      },
      useRef(initial) {
        const index = hookIndex++
        return hooks[index] ??= { current: initial }
      },
      useEffect(effect, deps) {
        const index = hookIndex++
        const previous = hooks[index]
        hooks[index] = deps
        if (!previous || deps.some((value, i) => value !== previous[i])) effects.push(effect)
      },
    },
    '@tarojs/components': new Proxy({}, { get: (_, component) => component }),
    '@tarojs/taro': taro,
    '@/services/api': api,
    '@/services/pinco': services,
    '@/store/usePincoStore': { usePincoStore: select => select({ userProfile: { user_id: 'test-user' }, isSending: false, seedConversation: async (...args) => { matches.push(args) } }) },
    '@/hooks/usePageAnalytics': { usePageAnalytics: noop },
    '@/utils/job-search': compile('utils/job-search.ts', {}),
    './index.module.scss': { default: {} },
  }).default

  function render() {
    hookIndex = 0
    const nodes = []
    function visit(node) {
      if (Array.isArray(node)) return node.map(visit).join('')
      if (typeof node === 'string') return node
      if (!node?.props) return ''
      const text = visit(node.props.children)
      nodes.push({ ...node, text })
      return text
    }
    const text = visit(page())
    effects.splice(0).forEach(effect => effect())
    return {
      text,
      textarea: nodes.find(node => node.type === 'Textarea').props,
      pickers: nodes.filter(node => node.type === 'Picker').map(n=>n.props),
      click(label) {
        const button = nodes.find(node => node.text.trim() === label && node.props.onClick)
        assert.ok(button, label)
        return button.props.onClick()
      },
    }
  }
  return { requests, navigations, render, matches, tabs, resolveSwitch:()=>finishSwitch?.() }
}

function submitSearch(render) {
  render().pickers[0].onChange({detail:{value:'2'}})
  render().click('🏢 BOSS直聘')
  render().pickers[1].onChange({ detail: { value: '4' } })
  render().textarea.onInput({ detail: { value: 'AI产品' } })
  render().click('搜索')
  render()
  return new Promise(resolve => setImmediate(resolve))
}

function resubmit(render, label) {
  render().click(label)
  render()
  return new Promise(resolve => setImmediate(resolve))
}

const fixtureJob = {
  title: 'AI产品经理（合成岗位）', company: '示例公司', location: '上海', platform: 'boss',
  source: '合成来源', url: 'https://example.com/test-job', verified_source: true,
}

test('503 and timeout keep a retryable failure, followed by verified cards on success', async () => {
  const { render, requests, navigations } = mount()
  const first = submitSearch(render)
  assert.match(requests[0].url, /\/api\/v1\/jobs\/search$/)
  assert.equal(requests[0].method, 'POST')
  assert.deepEqual(requests[0].data, {
    user_id: 'test-user', query: 'AI产品', city: '上海', platforms: 'boss',
    years_experience: 2, ignore_profile_years: false, refresh: false, limit: 20,
  })
  requests[0].resolve({ statusCode: 503, data: {} })
  await first
  assert.match(render().text, /搜索失败.*岗位搜索服务暂时不可用.*重试/)
  assert.doesNotMatch(render().text, /暂未找到符合条件的岗位/)
  assert.equal(render().textarea.value, 'AI产品')
  assert.equal(render().pickers[1].value, 4)

  // Edited keywords invalidate stale results (covered by market-search.test.mjs).
  const retry = resubmit(render, '重新搜索')
  assert.deepEqual(requests[1].data, requests[0].data)
  assert.equal(render().textarea.value, 'AI产品')
  requests[1].reject({ errMsg: 'request:fail timeout' })
  await retry
  assert.match(render().text, /搜索失败.*请求超时.*重试/)
  assert.doesNotMatch(render().text, /暂未找到符合条件的岗位/)

  const recovery = resubmit(render, '重新搜索')
  assert.deepEqual(requests[2].data, requests[0].data)
  requests[2].resolve({ statusCode: 200, data: { jobs: [fixtureJob] } })
  await recovery
  assert.match(render().text, /AI产品经理（合成岗位）.*合成来源/)
  assert.doesNotMatch(render().text, /搜索失败|暂未找到符合条件的岗位/)
  render().click('查看详情')
  assert.deepEqual(navigations, ['/pages/webview/index?url=' + encodeURIComponent(fixtureJob.url)])
})

test('public search retries keep refresh and show the empty state only after a successful response', async () => {
  const { render, requests } = mount()
  const first = submitSearch(render)
  requests[0].resolve({ statusCode: 200, data: { jobs: [] } })
  await first
  assert.match(render().text, /暂未找到符合条件的岗位.*可以换个关键词/)

  const refresh = resubmit(render, '补查公开来源')
  assert.deepEqual(requests[1].data, { ...requests[0].data, refresh: true })
  requests[1].reject({ errMsg: 'request:fail network disconnected' })
  await refresh
  assert.match(render().text, /搜索失败.*网络连接异常.*重试/)
  assert.doesNotMatch(render().text, /暂未找到符合条件的岗位/)

  const retry = resubmit(render, '重新搜索')
  assert.deepEqual(requests[2].data, requests[1].data)
  requests[2].resolve({ statusCode: 200, data: { jobs: [{ ...fixtureJob, verified_source: false }] } })
  await retry
  assert.match(render().text, /暂未找到符合条件的岗位.*可以换个关键词/)
  assert.doesNotMatch(render().text, /搜索失败|合成岗位/)
})

test('a late failure does not replace the result for a newer filter selection', async () => {
  const { render, requests } = mount()
  const first = submitSearch(render)
  render().pickers[0].onChange({detail:{value:'1'}})
  render()
  assert.equal(requests[1].data.city, '北京')
  requests[1].resolve({ statusCode: 200, data: { jobs: [fixtureJob] } })
  await new Promise(resolve => setImmediate(resolve))
  requests[0].resolve({ statusCode: 503, data: {} })
  await first
  assert.match(render().text, /AI产品经理（合成岗位）/)
  assert.doesNotMatch(render().text, /搜索失败/)
})

test('only an explicit choice expands an empty platform search, retaining city, years and keyword', async () => {
  const {render, requests, navigations} = mount()
  const first = submitSearch(render)
  requests[0].resolve({ statusCode: 200, data: { jobs: [] } })
  await first
  assert.equal(requests.length, 1)
  const next = resubmit(render, '保留条件，搜全部平台')
  const {platforms, ...rest} = requests[0].data
  assert.equal(platforms, 'boss')
  assert.deepEqual(JSON.parse(JSON.stringify(requests[1].data)), JSON.parse(JSON.stringify(rest)))
  requests[1].resolve({ statusCode: 200, data: { jobs: [] } })
  await next
  assert.doesNotMatch(render().text, /搜全部平台/)
  await render().click('粘贴已有 JD，继续辅导')
  assert.deepEqual(navigations, ['/pages/career/index?entry=manual-jd'])
  assert.equal(requests.length, 2)
})

test('network failure does not implicitly broaden the search or suggest an empty index', async () => {
  const {render, requests} = mount()
  const first = submitSearch(render)
  requests[0].reject({errMsg: 'request:fail timeout'})
  await first
  assert.doesNotMatch(render().text, /搜全部平台|粘贴已有 JD/)
  assert.match(render().text, /重新搜索/)
})


const assess=(extra={})=>({family:'产品',check:['需核实经验年限：标签1–3年','本科'],conflicts:[],missing:['大模型'],evidence_links:[],exercise:'用一个功能说明为何做、如何取舍、上线后用什么指标验证。',...extra})
const occurrence=(text,part)=>text.split(part).length-1
test('ordinary job search is concise; match mode shows only actual term evidence and groups shared conditions',async()=>{
 const {render,requests}=mount();const p=submitSearch(render);requests[0].resolve({statusCode:200,data:{jobs:[{...fixtureJob,requirements:'标签1–3年；本科',assessment:assess({conflicts:['与学历要求不符']})},{...fixtureJob,title:'第二合成岗位',url:'https://example.com/second',requirements:'本科；SQL',assessment:assess({check:['需核实经验年限：标签1–3年','本科','须掌握SQL'],missing:['大模型','工作流'],evidence_links:[{term:'SQL',id:'synthetic-evidence-id'}]})}]}});await p;let out=render().text;assert.equal(occurrence(out,'需核实经验年限：标签1–3年'),1);assert.doesNotMatch(out,/用一个功能说明|暂无直接的经历关键词重合|已确认经历曾提到/);assert.match(out,/与学历要求不符/);assert.match(out,/须掌握SQL/);assert.match(out,/标签1–3年；本科/)
 render().click('按经历匹配');out=render().text;assert.equal(requests.length,1);assert.equal(occurrence(out,'部分候选暂无直接的已确认经历关键词'),1);assert.match(out,/已确认经历曾提到 · SQL/);assert.match(out,/共同出现、尚未找到经历同词的术语：大模型/);assert.match(out,/该岗位公开材料中出现、经历尚无直接同词 · 工作流/);assert.doesNotMatch(out,/synthetic-evidence-id|用一个功能说明/);assert.match(out,/不代表能力缺失/)
 render().click('找岗位');out=render().text;assert.doesNotMatch(out,/已确认经历曾提到/);assert.equal(requests.length,1)
})
test('deep match enters existing career agent with query, city, years and honest source scope',async()=>{
 const {render,requests,matches,tabs}=mount();const p=submitSearch(render);requests[0].resolve({statusCode:200,data:{jobs:[]}});await p;render().click('按经历匹配');await render().click('开始经历匹配与投递建议');assert.deepEqual(tabs,['/pages/conversation/index']);assert.equal(matches.length,1);assert.equal(matches[0][0],'general');assert.match(matches[0][1],/AI产品/);assert.match(matches[0][1],/上海/);assert.match(matches[0][1],/2年/);assert.match(matches[0][1],/深入匹配使用全平台来源/);assert.match(matches[0][1],/确认检索范围/);assert.equal(requests.length,1)
})
test('one selected job can be explicitly saved then matched against a real JD in career coaching',async()=>{
 const {render,requests,navigations}=mount();const p=submitSearch(render);requests[0].resolve({statusCode:200,data:{jobs:[{...fixtureJob,requirements:'本科',assessment:assess()}]}});await p;render().click('按经历匹配');const saving=render().click('保存并匹配此岗');await Promise.resolve();assert.equal(requests.length,2);assert.match(requests[1].url,/workspace\/jobs$/);assert.equal(requests[1].data.source_url,fixtureJob.url);assert.equal(requests[1].data.jd_text,'');requests[1].resolve({statusCode:200,data:{created:true,job:{id:'synthetic-job'}}});await saving;assert.deepEqual(navigations,['/pages/career/index?job=synthetic-job'])
})
test('source failure titles are distinct from a complete search with no jobs',async()=>{
 const {render,requests}=mount();const p=submitSearch(render);requests[0].resolve({statusCode:200,data:{jobs:[],query_analysis:{status:'sources_unavailable',message:'公开岗位来源暂不可用，本次检索未完成'}}});await p;assert.match(render().text,/岗位来源暂不可用/);assert.doesNotMatch(render().text,/暂未找到符合条件的岗位/);const p2=resubmit(render,'重新搜索');requests[1].resolve({statusCode:200,data:{jobs:[],query_analysis:{status:'partial_no_qualified_candidates',message:'部分来源暂不可用'}}});await p2;assert.match(render().text,/部分来源暂不可用/);const p3=resubmit(render,'重新搜索');requests[2].resolve({statusCode:200,data:{jobs:[],query_analysis:{status:'no_qualified_candidates'}}});await p3;assert.match(render().text,/暂未找到符合条件的岗位/)
})

test('deep match starts its task before navigation promise resolves and prevents rapid duplicate taps',async()=>{
 const {render,matches,tabs,resolveSwitch}=mount({deferSwitch:true});render().click('按经历匹配')
 const pending=render().click('开始经历匹配与投递建议')
 assert.equal(matches.length,1);assert.deepEqual(tabs,['/pages/conversation/index'])
 await render().click('开始经历匹配与投递建议');assert.equal(matches.length,1)
 resolveSwitch();await pending
})


test('search error shows only server-generated reference and clears it on retry',async()=>{
 const {render,requests}=mount();const first=submitSearch(render);const tid='0123456789abcdef0123456789abcdef';requests[0].resolve({statusCode:500,header:{'x-pinco-search-trace':tid},data:{detail:'SYNTHETIC_PRIVATE_UI_TEXT'}});await first;assert.match(render().text,new RegExp('错误参考码：'+tid));assert.doesNotMatch(render().text,/SYNTHETIC_PRIVATE_UI_TEXT/);const retry=resubmit(render,'重新搜索');assert.doesNotMatch(render().text,/错误参考码/);requests[1].reject({errMsg:'request:fail timeout'});await retry;assert.match(render().text,/请求超时/);assert.doesNotMatch(render().text,/错误参考码/)
})
