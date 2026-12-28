import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import React from 'react'
import classnames from 'classnames'

function compile(file, imports = {}) {
  const { outputText } = ts.transpileModule(readFileSync('src/' + file, 'utf8'), {
    fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React },
  })
  const obj = {}
  new Function('exports', 'require', outputText)(obj, id => imports[id])
  return obj
}
const formatting = compile('utils/chat-reply.ts')
const actions = compile('utils/career-entry.ts')
const search = compile('utils/job-search.ts')
const reply = { id: '1', role: 'assistant', type: 'text', content: '一次小练习', guide: { kind: 'explore', directions: [] } }

test('shortcuts cover first visit, campus, in-work development and each application state', () => {
  const first = ['适合', '实习', '成长', '工作机会', '工作机会', '进展', '模拟面试', '进展', '复盘', 'Offer']
  ;['start','graduate','growth','resume','target','saved','applied','interview','rejected','offer'].forEach((key,i) => {
    const entries = actions.entriesFor(key)
    assert.ok(entries[0].title.includes(first[i]), key)
    assert.ok(entries.every(e => e.prompt || e.kind))
  })
  assert.deepEqual(actions.entriesFor('unknown'), actions.entriesFor('start'))
})

test('never interrupt a clarification, existing actions, emotional support or a pending reply', () => {
  for (const props of [{ role:'user' }, { transient:true }, { id:'welcome' }, { awaitingAnswer:true }, { quickActions:[{}] }]) {
    assert.deepEqual(actions.afterReply({...reply, ...props}, 'general', true), [])
  }
  assert.deepEqual(actions.afterReply(reply, 'emotion', true), [])
  assert.ok(actions.afterReply(reply, 'general', false).some(e => e.kind === 'search'))
  assert.ok(actions.afterReply({...reply, type:'jd'}, 'general', false).some(e => e.kind === 'interview'))
  assert.equal(actions.afterReply(reply, 'general', true)[0].kind, 'jd')
})

test('saving preserves attribution and never turns a snippet into a complete JD', () => {
  const item = search.savedCandidate({url:'https://example.com/job',summary:'片段',requirements:'SQL'})
  assert.equal(item.source_url, 'https://example.com/job')
  assert.equal(item.jd_text, '')
  assert.equal(item.requirements, 'SQL')
  assert.equal(item.status, 'saved')
})

// Exercise the actual page tree and handlers. Native text composition is covered by chat-turn.test.mjs.
function mount(navigate) {
  const shows = []
  const calls = []
  const hooks = []
  let i
  const noop = () => {}
  const state = {conversationId:'s',composerDrafts:{s:{value:'还没发的草稿'}},conversationHistory:[],jobProgress:[],
    conversationMeta:{scenario:'general'},messages:[{id:'welcome',role:'assistant'}],jobSearchResults:[],
    seedConversation:(...args)=>calls.push(args),openConversation:noop}
  const usePincoStore = Object.assign(fn=>fn(state),{getState:()=>state})
  const app = compile('pages/conversation/index.tsx', {
    react:{default:React, useRef:current=>{const n=i++; return hooks[n]??={current}},useMemo:fn=>fn(),useEffect:noop,
      useState(value){const n=i++; if (!(n in hooks)) hooks[n]=typeof value==='function'?value():value
        return [hooks[n], next=>{hooks[n]=typeof next==='function'?next(hooks[n]):next}]}},
    classnames:{default:classnames},'./index.module.scss':{default:{}},
    '@tarojs/components':new Proxy({},{get:(_,key)=>key}),
    '@tarojs/taro':{default:{getRecorderManager:noop, getStorageSync:noop, showActionSheet:async opt=>{
      calls.push(opt.itemList);return {tapIndex:2}}, navigateTo:obj=>{calls.push(obj.url); return navigate?.()},
      showToast:({title}) => calls.push(title),showShareMenu:async()=>{},setClipboardData:({data}) => calls.push(data)},
      useShareAppMessage:noop,useLoad:noop,useDidHide:noop,useDidShow:fn=>shows.push(fn),useUnload:noop},
    '@/services/api':{apiRequest:async()=>({notices:[{id:'demo',kind:'job',title:'产品助理',note:'重庆'}]})},
    '@/store/usePincoStore':{usePincoStore},'@/services/analytics':{trackProductEvent:noop},
    '@/hooks/usePageAnalytics':{usePageAnalytics:noop},'@/utils/chat-reply':formatting,'@/utils/career-entry':actions,'@/utils/job-search':search,
  }).default
  return {state,calls,show:()=>shows.forEach(fn=>fn()),render(){
    shows.length=0
    i=0
    const buttons = new Map(), labels = [], editors = [], selectable = []
    function scan(el,onClick){
      if (Array.isArray(el)) return el.forEach(v=>scan(v,onClick))
      if (typeof el === 'string') {labels.push(el); if (onClick) buttons.set(el,onClick); return}
      if (!el?.props) return
      if (el.type==='Text' && el.props.userSelect) selectable.push(el.props.children)
      if (el.type==='pinco-chat-editor') editors.push(el.props)
      scan(el.props.children,el.props.onClick || onClick)
    }
    scan(app())
    assert.equal(editors.length,1)
    assert.equal(editors[0].command.value,'还没发的草稿')
    return {labels,selectable,click:key=>{assert.ok(buttons.has(key),key); buttons.get(key)()}}
  }}
}

test('chat first visit, capability selection, active reply and menu retain the editor', async () => {
  const {state,calls,render}=mount()
  const first=render()
  first.click('探索方向')
  assert.match(calls.at(-1)[1],/不知道该投什么岗位/)
  first.click('岗位匹配')
  assert.match(calls.at(-1)[1],/真实岗位/)
  first.click('岗位辅导')
  await Promise.resolve()
  assert.equal(calls.at(-1),'/pages/career/index')
  state.messages=[reply]
  const active=render()
  assert.ok(!active.labels.includes('探索方向'))
  assert.ok(active.labels.includes('分析能力差距'))
  active.click('更多')
  const menu=render()
  assert.ok(menu.labels.includes('探索方向') && menu.labels.includes('转发邀请'))
  menu.click('收起')
  state.conversationMeta.scenario='emotion'
  assert.ok(!render().labels.includes('分析能力差距'))
})

const sample = [
  '### 你可以这样练',
  '- **模拟面试**：行为面和专业面都能练',
  '- **JD 解读与投递策略**- **岗位检索**：核对原页面',
  '-',
  '**职业方向探索**',
  '：从具体做过的事倒推适合的方向',
  '',
  '**我不能保证任何岗位还在招**',
  '。 **A** 技术深挖（追问 Agent 方案、评测） **B** 案例或开放题 **C** 聊得顺畅，之后没有下文**D** 被评价为偏执行',
].join('\r\n')
const expected = ['你可以这样练','• 模拟面试：行为面和专业面都能练','• JD 解读与投递策略','• 岗位检索：核对原页面',
  '• 职业方向探索：从具体做过的事倒推适合的方向','我不能保证任何岗位还在招。','A. 技术深挖（追问 Agent 方案、评测）',
  'B. 案例或开放题','C. 聊得顺畅，之后没有下文','D. 被评价为偏执行']

test('stream, final and restored replies have one plain selectable Text per row; copy uses what is visible', () => {
  const {state,render,calls} = mount()
  state.isStreaming=true
  state.streamingContent=sample
  const bodies=expected.map(row=>row.replace(/^(?:•|[A-D]\.) /,''))
  assert.deepEqual(render().selectable,bodies)
  state.isStreaming=false
  state.messages=[{...reply,content:sample,agentNextAction:'核对原页面'}]
  const page=render()
  assert.deepEqual(page.selectable,bodies)
  assert.deepEqual(page.labels.filter(label=>/^(?:•|[A-D]\.)$/.test(label)), ['•','•','•','•','A.','B.','C.','D.'])
  assert.ok(!page.labels.includes('学姐建议的下一步'))
  page.click('复制')
  assert.equal(calls.at(-1), expected.slice(0,5).join('\n')+'\n\n'+expected.slice(5).join('\n'))
  state.messages=[{...reply,role:'user',content:sample}]
  assert.deepEqual(render().selectable,[sample])
})

test('reply formatting preserves code-like names, links, punctuation, and partial tokens', () => {
  const text='A/B Test、C++、AI-PM、-10% 和 **STAR**。\nhttps://example.org/job?id=1&city=sh'
  assert.equal(formatting.replyText(text),text.replaceAll('**',''))
  for (const raw of ['A 公司和 B 公司', '可以选择 **A** 或 **B**', 'C 语言与 C++']) {
    assert.equal(formatting.replyText(raw), raw.replaceAll('**',''))
  }
  assert.equal(formatting.replyLines('- **面试',true)[0].text,'• 面试')
  assert.equal(formatting.replyText('**结论**\n\n\n请继续。'),'结论\n\n请继续。')
})

test('progress navigation waits for return, unlocks on failure and allows retry', async () => {
  let reject
  const {render,calls,show}=mount(()=>new Promise((_,fail)=>{reject=fail}))
  const page=render()
  const open=()=>page.click('我的求职进展')
  open(); open()
  assert.deepEqual(calls,['/pages/career/index'])
  reject(Error('offline'))
  await Promise.resolve()
  assert.match(calls[1],/没能打开/)
  open(); open()
  assert.equal(calls.length,3)
  show()
  open()
  assert.equal(calls.length,4)
})

test('notice link remains mounted during the WeChat transition and closes on return', async () => {
  const {render,state,calls,show} = mount()
  state.userProfile = {user_id:'synthetic'}
  state.messages = [reply]
  render()
  show()
  await Promise.resolve()
  render().click('我的求职进展')
  const link = '查看全部进展和职业档案 →'
  const panel = render()
  panel.click(link)
  panel.click(link)
  await Promise.resolve()
  assert.deepEqual(calls, ['/pages/career/index'])
  assert.ok(render().labels.includes(link))
  show()
  assert.ok(!render().labels.includes(link))
})
