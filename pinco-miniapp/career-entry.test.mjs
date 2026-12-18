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
function mount() {
  const calls = []
  const hooks = []
  let i
  const noop = () => {}
  const state = {conversationId:'s',composerDrafts:{s:{value:'还没发的草稿'}},conversationHistory:[],jobProgress:[],
    conversationMeta:{scenario:'general'},messages:[{id:'welcome',role:'assistant'}],jobSearchResults:[],
    seedConversation:(...args)=>calls.push(args),openConversation:noop}
  const usePincoStore = Object.assign(fn=>fn(state),{getState:()=>state})
  const app = compile('pages/conversation/index.tsx', {
    react:{default:React, useRef:current=>({current}),useMemo:fn=>fn(),useEffect:noop,
      useState(value){const n=i++; if (!(n in hooks)) hooks[n]=typeof value==='function'?value():value
        return [hooks[n], next=>{hooks[n]=typeof next==='function'?next(hooks[n]):next}]}},
    classnames:{default:classnames},'./index.module.scss':{default:{}},
    '@tarojs/components':new Proxy({},{get:(_,key)=>key}),
    '@tarojs/taro':{default:{getRecorderManager:noop, getStorageSync:noop, showActionSheet:async opt=>{
      calls.push(opt.itemList);return {tapIndex:2}}, navigateTo:obj=>calls.push(obj.url)},
      useShareAppMessage:noop,useLoad:noop,useDidHide:noop,useDidShow:noop,useUnload:noop},
    '@/store/usePincoStore':{usePincoStore},'@/services/analytics':{trackProductEvent:noop},
    '@/hooks/usePageAnalytics':{usePageAnalytics:noop},'@/utils/career-entry':actions,'@/utils/job-search':search,
  }).default
  return {state,calls,render(){
    i=0
    const buttons = new Map(), labels = [], editors = []
    function scan(el,onClick){
      if (Array.isArray(el)) return el.forEach(v=>scan(v,onClick))
      if (typeof el === 'string') {labels.push(el); if (onClick) buttons.set(el,onClick); return}
      if (!el?.props) return
      if (el.type==='pinco-chat-editor') editors.push(el.props)
      scan(el.props.children,el.props.onClick || onClick)
    }
    scan(app())
    assert.equal(editors.length,1)
    assert.equal(editors[0].command.value,'还没发的草稿')
    return {labels,click:key=>{assert.ok(buttons.has(key),key); buttons.get(key)()}}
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
