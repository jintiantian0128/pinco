import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'

const src = (file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8')
const transpile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const storeCode = transpile(src('./src/store/usePincoStore.ts'))
const composerSource = ts.createSourceFile('conversation.tsx', src('./src/pages/conversation/index.tsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const composerHandlers = new Map()
const testedComposerHandlers = [
  'handleSend', 'syncComposerFinalValue', 'updateDraft', 'mirrorDraft', 'syncDraftEditMode',
  'switchComposerDraft',
]
function findComposerHandlers(node) {
  if (ts.isVariableDeclaration(node) && testedComposerHandlers.includes(node.name.getText(composerSource))) {
    composerHandlers.set(node.name.getText(composerSource), node.getText(composerSource))
  }
  ts.forEachChild(node, findComposerHandlers)
}
findComposerHandlers(composerSource)
const composerCode = transpile([...composerHandlers.values()].map((source) => `const ${source}`).join('\n') + '\nObject.assign(exports, {handleSend, sync: syncComposerFinalValue, updateDraft, switchComposerDraft})')
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function harness({ bootstrap, reply, request, search, stored = new Map(), clock = Date } = {}) {
  const chatCalls = []
  const apiCalls = []
  const logs = [], toasts = []
  const taro = {
    getStorageSync: (key) => stored.get(key),
    setStorageSync: (key, value) => stored.set(key, value),
    removeStorageSync: (key) => stored.delete(key),
    showToast(value) { toasts.push(value) },
    showLoading() {}, hideLoading() {},
  }
  const modules = {
    zustand: { create: (init) => {
      let state
      const getState = () => state
      const setState = (partial) => { state = { ...state, ...(typeof partial === 'function' ? partial(state) : partial) } }
      state = init(setState, getState)
      return { getState, setState }
    } },
    '@tarojs/taro': taro,
    '@/services/pinco': { searchJobsByPlatform: search },
    '@/utils/format': { buildConversationTitle: () => 'Pinco 对话' },
    '@/utils/session': {},
    '@/utils/wechat': { getMiniappRuntimeInfo: () => ({}) },
    '@/services/analytics': { trackProductEvent() {} },
    '@/services/api': {
      setApiSessionRecoveryHandler() {},
      getApiBaseUrl: () => 'fixture',
      apiRequest: async (path, method, data) => {
        apiCalls.push({ path, method, data })
        if (request) await request(path, method, data)
        if (path === '/api/v1/account/messages/clear') return { messages: [] }
        if (!path.startsWith('/api/v1/chat/tasks')) return {}
        chatCalls.push({ path, method, data })
        return reply ? reply(path, method, data) : { status: 'completed', result: { response: '测试回复' } }
      },
    },
  }
  const exports = {}
  vm.runInNewContext(storeCode, {
    exports, require: (id) => { assert.ok(id in modules, id); return modules[id] },
    console: { info: (...x) => logs.push(x), warn: (...x) => logs.push(x), error: (...x) => logs.push(x) }, setTimeout, clearTimeout,
    Date: clock,
    process: { env: { TARO_ENV: 'weapp' } },
  })
  const store = exports.usePincoStore
  const user = { user_id: 'test-user' }
  store.setState({ userProfile: bootstrap ? null : user, bootstrap: async () => {
    await bootstrap?.promise
    store.setState({ userProfile: user })
  } })
  return { ...store, chatCalls, apiCalls, stored, logs, toasts }
}

function composer(store, initialValue = store.getState().composerDrafts[store.getState().conversationId]?.value || '') {
  const editorConversationId = {current: store.getState().conversationId}
  const draftRef = { current: initialValue }, draftRevisionRef = { current: 0 }
  const editorCommandId = { current: 0 }, draftCaretRef = { current: { start: 0, end: 0 } }
  const editingMessageIdRef = { current: store.getState().composerDrafts[editorConversationId.current]?.editingMessageId || null }
  const commands = []
  const exports = {}
  vm.runInNewContext(composerCode, {
    exports, usePincoStore: store, draftRef, draftRevisionRef, editorCommandId,
    editorConversationId, editingMessageIdRef, setEditingMessageId() {},
    setDraft() {}, setEditorCommand: (command) => commands.push(command), draftCaretRef,
    editAndResendMessage: (...args) => store.getState().editAndResendMessage(...args),
    sendMessage: (...args) => store.getState().sendMessage(...args),
  })
  return {
    updateDraft: exports.updateDraft,
    handleSend: (value) => exports.handleSend(typeof value === 'string' ? { detail: { value, commandId: editorCommandId.current } } : undefined),
    sync: (value, commandId = editorCommandId.current) => exports.sync({ detail: { value, commandId } }),
    edit: (value, cursor) => exports.sync({ detail: { value, cursor, commandId: editorCommandId.current } }, true),
    selection: (selectionStart, selectionEnd) => exports.sync({ detail: { selectionStart, selectionEnd, commandId: editorCommandId.current } }),
    navigate: (sessionId) => {
      if (!store.getState().flushComposerDrafts()) return false
      if (sessionId) store.getState().switchToConversation(sessionId)
      else store.getState().createNewConversation()
      exports.switchComposerDraft()
      return true
    },
    commands, cursor: () => draftCaretRef.current, value: () => draftRef.current,
  }
}

test('cold start accepts one submission; rejects the second before the first network call', async () => {
  const bootstrap = deferred()
  const h = harness({ bootstrap })
  let accepted = 0
  const options = { onAccepted: () => { accepted++ } }
  const first = h.getState().sendMessage('第一条', 'text', undefined, options)
  const second = h.getState().sendMessage('请保留为草稿', 'text', undefined, options)
  bootstrap.resolve()
  await Promise.all([first, second])
  assert.equal(accepted, 1)
  assert.equal(h.chatCalls.length, 1)
  assert.equal(h.getState().messages.filter((m) => m.role === 'user').length, 1)
})

test('a late reply goes to its original conversation, without adopting the new conversation', async () => {
  const response = deferred()
  const h = harness({ reply: () => response.promise })
  const first = h.getState().sendMessage('原会话的提问')
  h.getState().createNewConversation()
  response.resolve({ status: 'completed', result: { response: '原会话的回复' } })
  await first
  assert.equal(h.getState().messages.some((m) => m.content === '原会话的回复'), false)
  assert.equal(h.getState().conversationHistory[0].messages.at(-1).content, '原会话的回复')
  assert.equal(h.getState().isSending, false)
})

test('waiting keeps the latest keyboard input; late blur cannot resurrect a submitted draft', async () => {
  const response = deferred()
  const h = harness({ reply: () => response.promise })
  const ui = composer(h, '你好')
  const first = ui.handleSend('你好世界')
  assert.equal(ui.value(), '')
  ui.sync('你好世界', 0)
  assert.equal(ui.value(), '')
  await ui.handleSend('第二句保留')
  assert.equal(ui.value(), '第二句保留')
  assert.equal(h.chatCalls.length, 1)
  assert.equal(h.chatCalls[0].data.messages.at(-1).content, '你好世界')
  response.resolve({ status: 'completed', result: { response: '第一句回复' } })
  await first
  assert.equal(ui.value(), '第二句保留')
})

test('acceptance after delayed startup does not clear newer edits', async () => {
  const bootstrap = deferred()
  const h = harness({ bootstrap })
  const ui = composer(h, '第一句')
  const submission = ui.handleSend()
  ui.updateDraft('较晚输入的新草稿')
  bootstrap.resolve()
  await submission
  assert.equal(ui.value(), '较晚输入的新草稿')
  assert.equal(h.chatCalls[0].data.messages.at(-1).content, '第一句')
})

test('partial reply reaches the current view; foreground resume does not start another task', async () => {
  const completion = deferred()
  const status = deferred()
  const h = harness({ reply: (path, method) => method === 'POST'
    ? { task_id: 'partial-task', status: 'running', content: '前半段' }
    : (status.resolve(), completion.promise) })
  const send = h.getState().sendMessage('请输出')
  await status.promise
  assert.equal(h.getState().streamingContent, '前半段')
  await h.getState().recoverPendingChat()
  assert.equal(h.chatCalls.filter((call) => call.method === 'POST').length, 1)
  completion.resolve({ status: 'completed', result: { response: '前半段和后半段' } })
  await send
  assert.equal(h.getState().messages.at(-1).content, '前半段和后半段')
  assert.equal(h.getState().streamingContent, '')
})

test('reopening resumes the saved task by ID and updates an archived original conversation once', async () => {
  const userMessage = { id: 'origin-user', role: 'user', content: '恢复这条', createdAt: 1 }
  const stored = new Map([
    ['pinco_current_conversation_id_v1', 'currently-open'],
    ['pinco_conversation_history_v1', JSON.stringify([{ id: 'original', scenario: 'general', messages: [userMessage] }])],
    ['pinco_pending_chat_v1', JSON.stringify({ requestId: 'test-existing', taskId: 'saved-task', userMessageId: userMessage.id, conversationId: 'original', scenario: 'general' })],
  ])
  const h = harness({ stored })
  await Promise.all([h.getState().recoverPendingChat(), h.getState().recoverPendingChat()])
  assert.equal(h.chatCalls.length, 1)
  assert.equal(h.chatCalls[0].method, 'GET')
  assert.match(h.chatCalls[0].path, /\/saved-task\?/)
  assert.equal(h.getState().conversationId, 'currently-open')
  assert.equal(h.getState().messages.some((item) => item.content === '测试回复'), false)
  assert.equal(h.getState().conversationHistory[0].messages.at(-1).id, 'assistant-test-existing')
  assert.equal(stored.has('pinco_pending_chat_v1'), false)
})

test('failed reply keeps the original turn; retry reuses its ID and does not add a duplicate user message', async () => {
  let attempt = 0
  const h = harness({ reply: () => ++attempt === 1
    ? { status: 'failed', error: { code: 'TEST_FAILURE' } }
    : { status: 'completed', result: { response: '重试成功' } } })
  await h.getState().sendMessage('只留一条提问')
  const retry = h.getState().messages.at(-1).quickActions[0]
  assert.equal(h.getState().isSending, false)
  assert.equal(h.getState().messages.at(-1).transient, true)
  await h.getState().sendMessage(retry.prompt, 'text', undefined, retry)
  assert.equal(h.chatCalls[0].data.request_id, h.chatCalls[1].data.request_id)
  assert.equal(h.getState().messages.filter((item) => item.role === 'user').length, 1)
  assert.equal(h.getState().messages.at(-1).content, '重试成功')
})

test('an ambiguous transport failure retries with the original request ID', async () => {
  let attempt = 0
  const h = harness({ reply: () => {
    if (++attempt === 1) throw Object.assign(new Error('Network timeout'), { statusCode: 503 })
    return { status: 'completed', result: { response: '恢复成功' } }
  } })
  await h.getState().sendMessage('断网时保留')
  assert.equal(h.chatCalls.length, 2)
  assert.ok(h.chatCalls[0].data.request_id)
  assert.equal(h.chatCalls[0].data.request_id, h.chatCalls[1].data.request_id)
  assert.equal(h.getState().messages.at(-1).content, '恢复成功')
})

test('a local write failure leaves the draft intact and does not contact the model', async () => {
  const stored = new Map()
  const realSet = stored.set.bind(stored)
  stored.set = (key, value) => {
    if (key === 'pinco_messages_v2') throw new Error('Storage is full')
    return realSet(key, value)
  }
  const h = harness({ stored })
  const ui = composer(h, '保留我')
  await ui.handleSend()
  assert.equal(ui.value(), '保留我')
  assert.equal(h.chatCalls.length, 0)
  assert.equal(stored.has('pinco_pending_chat_v1'), false)
  assert.equal(h.getState().isSending, false)
})

test('slow bootstrap and POST do not report model processing before a queued and running receipt', async () => {
  const startup = deferred(), post = deferred(), firstPoll = deferred(), lastPoll = deferred()
  let polls = 0
  const h = harness({ bootstrap: startup, reply: (_path, method) => method === 'POST' ? post.promise
    : (++polls === 1 ? firstPoll : lastPoll).promise })
  const ui = composer(h, '查看发送回执')
  const send = ui.handleSend()
  assert.equal(h.getState().chatPhase, 'preparing')
  assert.equal(h.getState().isSending, true)
  assert.equal(ui.value(), '查看发送回执')
  assert.equal(h.chatCalls.length, 0)
  startup.resolve()
  await new Promise(setImmediate)
  assert.equal(h.getState().chatPhase, 'submitting')
  assert.equal(ui.value(), '')
  assert.ok(h.getState().messages.some((item) => item.content === '查看发送回执'))
  assert.equal(h.chatCalls.length, 1)
  post.resolve({ task_id: 'receipt-test', status: 'queued' })
  await new Promise(setImmediate)
  assert.equal(h.getState().chatPhase, 'queued')
  firstPoll.resolve({ task_id: 'receipt-test', status: 'running' })
  while (!polls) await new Promise((resolve) => setTimeout(resolve, 20))
  await new Promise(setImmediate)
  assert.equal(h.getState().chatPhase, 'running')
  lastPoll.resolve({ task_id: 'receipt-test', status: 'completed', result: { response: '已回复' } })
  await send
  assert.equal(h.getState().chatPhase, 'idle')
  assert.equal(h.getState().messages.at(-1).content, '已回复')
})

test('timeout before a receipt is reported as unconfirmed, and the original request can be retried', async () => {
  let now = 10, attempts = 0
  class Clock extends Date { static now() { return now } }
  const h = harness({ clock: Clock, reply: () => {
    if (++attempts === 1) {
      now += 181000
      throw Object.assign(new Error('Network timeout'), { statusCode: 503 })
    }
    return { task_id: 'same-task', status: 'completed', result: { response: '恢复成功' } }
  } })
  await h.getState().sendMessage('确认回执失败的提示')
  const failure = h.getState().messages.at(-1)
  assert.match(failure.content, /暂未确认这条消息是否送达/)
  assert.equal(h.getState().chatPhase, 'idle')
  await h.getState().sendMessage(failure.quickActions[0].prompt, 'text', undefined, failure.quickActions[0])
  assert.equal(h.chatCalls[0].data.request_id, h.chatCalls[1].data.request_id)
  assert.equal(h.getState().messages.filter((item) => item.role === 'user').length, 1)
})

test('native editing, selection, and composition emit results without rewriting value, focus, or caret', () => {
  let config
  vm.runInNewContext(src('./src/native/chat-editor/index.js'), { Component: (value) => { config = value } })
  const writes = [], events = []
  const native = {
    data: config.data,
    setData(patch) { writes.push(patch); this.data = { ...this.data, ...patch } },
    triggerEvent(name, detail) { events.push({ name, detail }) },
    ...config.methods,
  }
  const dispatch = (method, detail, commandId = 0) => native[method]({ currentTarget: { dataset: { commandId } }, detail })
  dispatch('onInput', { value: '甲乙丁戊', cursor: 2 })
  dispatch('onInput', { value: '甲丁戊', cursor: 1 })
  dispatch('onSelection', { selectionStart: 1, selectionEnd: 2 })
  dispatch('onInput', { value: '甲替换戊', cursor: 3 })
  dispatch('onCompositionEnd', { value: '甲替换戊\n第二行（语音转写）', cursor: 13 })
  assert.equal(writes.length, 0)
  assert.deepEqual(events.map(({ name, detail }) => [name, detail.cursor]), [
    ['draftedit', 2], ['draftedit', 1], ['draftselection', undefined], ['draftedit', 3], ['draftfinal', 13],
  ])
  const clear = { id: 1, value: '', focus: false, start: 0, end: 0 }
  config.properties.command.observer.call(native, clear)
  config.properties.command.observer.call(native, clear)
  dispatch('onBlur', { value: '应忽略的旧框文字', cursor: 9 })
  assert.equal(writes.length, 1)
  assert.equal(events.length, 5)
  dispatch('onInput', { value: '继续输入', cursor: 4 }, 1)
  assert.equal(events.at(-1).detail.value, '继续输入')
})

test('middle deletes, selection replacement, and multiline inserts keep the native cursor during a reply', async () => {
  const result = deferred()
  const h = harness({ reply: () => result.promise })
  const ui = composer(h, '先发第一问')
  const first = ui.handleSend()
  assert.equal(ui.commands.length, 1) // Only the explicitly accepted send clears.
  for (const [value, cursor] of [
    ['甲乙丙丁戊', 3], ['甲乙丁戊', 2], ['甲丁戊', 1],
    ['甲语音转写戊', 5], ['甲语音转写\n第二行戊', 9],
  ]) {
    ui.edit(value, cursor)
    assert.equal(ui.value(), value)
    assert.equal(ui.cursor().start, cursor)
    assert.equal(ui.cursor().end, cursor)
    assert.equal(ui.commands.length, 1)
  }
  ui.selection(1, 5)
  ui.edit('甲换词\n第二行戊', 3)
  assert.equal(ui.cursor().start, 3)
  result.resolve({ status: 'completed', result: { response: '第一问的回复' } })
  await first
  assert.equal(ui.value(), '甲换词\n第二行戊')
  assert.equal(ui.commands.length, 1)
})

test('draft-only sessions can be reopened, stay local, and restore the exact multiline text after a cold restart', async () => {
  const h = harness()
  const original = h.getState().conversationId
  const ui = composer(h)
  const text = '  第一行\n第二行📝 '
  ui.edit(text, text.length)
  ui.navigate()
  assert.equal(ui.value(), '')
  assert.equal(h.getState().composerDrafts[original].value, text)
  assert.ok(!h.getState().conversationHistory.some((session) => session.id === original))
  ui.edit('另一会话的草稿', 8)
  const otherId = h.getState().conversationId
  ui.navigate(original)
  assert.equal(ui.value(), text)
  ui.sync('过期的另一会话事件', 1)
  assert.equal(ui.value(), text)
  const reopened = harness({ stored: h.stored })
  const nextUi = composer(reopened)
  assert.equal(reopened.getState().conversationId, original)
  assert.equal(nextUi.value(), text)
  nextUi.navigate(otherId)
  assert.equal(nextUi.value(), '另一会话的草稿')
  await new Promise(setImmediate)
  assert.equal(h.apiCalls.length + reopened.apiCalls.length, 0)
})

test('native selection gestures never rewrite the field; cut and paste update the local draft', () => {
  const h = harness()
  const ui = composer(h)
  const id = h.getState().conversationId
  ui.edit('选择这段，再粘贴', 4)
  ui.selection(0, 4) // Native handles/copy do not edit text.
  assert.equal(ui.commands.length, 0)
  assert.equal(h.getState().composerDrafts[id].value, '选择这段，再粘贴')
  ui.edit('，再粘贴', 0) // Native cut.
  ui.edit('第一行\n第二行，再粘贴', 7) // Native paste at the caret.
  assert.equal(ui.commands.length, 0)
  ui.selection(0, ui.value().length) // Native select-all must not recreate/focus the editor.
  assert.equal(ui.commands.length, 0)
  assert.equal(ui.cursor().start, 0)
  assert.equal(ui.cursor().end, ui.value().length)
  ui.edit('', 0) // Select-all then cut must not come back after reload.
  assert.equal(h.getState().flushComposerDrafts(), true)
  assert.equal(harness({ stored: h.stored }).getState().composerDrafts[id], undefined)
  assert.equal(h.apiCalls.length, 0)
})

test('an accepted draft does not reappear; new typing during the reply is persisted separately', async () => {
  const completion = deferred()
  const h = harness({ reply: () => completion.promise })
  const id = h.getState().conversationId
  const ui = composer(h)
  ui.edit('发出这条', 4)
  h.getState().flushComposerDrafts()
  const pending = ui.handleSend()
  assert.equal(harness({ stored: h.stored }).getState().composerDrafts[id], undefined)
  ui.edit('还没发的下一条', 7)
  h.getState().flushComposerDrafts()
  completion.resolve({ status: 'completed', result: { response: '已回应' } })
  await pending
  assert.equal(harness({ stored: h.stored }).getState().composerDrafts[id].value, '还没发的下一条')
  assert.equal(h.chatCalls.length, 1)
})

test('local storage failure keeps the visible draft and postpones navigation until it can be saved', () => {
  const stored = new Map()
  const set = stored.set.bind(stored)
  stored.set = (key, value) => {
    if (key === 'pinco_composer_drafts_v1') throw new Error('Storage is full')
    return set(key, value)
  }
  const h = harness({ stored })
  const id = h.getState().conversationId
  const ui = composer(h)
  ui.edit('不能丢掉', 4)
  assert.equal(ui.navigate(), false)
  assert.equal(h.getState().conversationId, id)
  assert.equal(ui.value(), '不能丢掉')
  stored.set = set
  assert.equal(ui.navigate(), true)
  assert.equal(h.getState().composerDrafts[id].value, '不能丢掉')
})

test('discard a draft-only conversation locally, and clearing all history drops pending draft saves', async () => {
  const h = harness()
  const id = h.getState().conversationId
  const ui = composer(h)
  ui.edit('待删除草稿', 5)
  ui.navigate()
  h.getState().deleteConversation(id)
  assert.equal(h.getState().composerDrafts[id], undefined)
  assert.equal(h.apiCalls.length, 0)
  ui.edit('另一个待删除的草稿', 8)
  await h.getState().clearMessages()
  assert.deepEqual(h.apiCalls.map(({ path }) => path), ['/api/v1/account/messages/clear'])
  assert.equal(h.stored.has('pinco_composer_drafts_v1'), false)
  assert.equal(Object.keys(h.getState().composerDrafts).length, 0)
})

const bookingDeferred = () => { let resolve,reject; const promise=new Promise((a,b)=>{resolve=a;reject=b}); return {promise,resolve,reject} }
const bookingRow = (id='booking-a',status_code='intent_submitted')=>({id,status_code})
const bookingNotice = id=>({id})
const bookingPayload={expert_id:'synthetic-expert',expert_name:'Synthetic',topic:'职业方向',slot:'2026-12-30 10:00',desc:'合成描述',consultation_type:'chat'}
async function bookingReadFixture(login=async()=>({}),timer=setTimeout){
 const {create}=await import('zustand')
 const reads=[],notices=[],creates=[],cancels=[],bootstraps=[]
 const pending=(list,data)=>{const d=bookingDeferred();list.push({...data,...d});return d.promise}
 const noop=()=>{}
 const modules={zustand:{create},'@tarojs/taro':{getStorageSync:noop,setStorageSync:noop,removeStorageSync:noop,showToast:noop},
  '@/services/pinco':{createBooking:payload=>pending(creates,{payload}),bootstrapMiniapp:payload=>pending(bootstraps,{payload})},
  '@/utils/format':{buildConversationTitle:()=> '测试对话'}, '@/utils/session':{getBootstrapPayload:login}, '@/utils/wechat':{getMiniappRuntimeInfo:()=>({})},
  '@/services/analytics':{trackProductEvent:noop},'@/services/api':{setApiSessionToken:noop,setApiSessionRecoveryHandler:noop,getApiBaseUrl:()=> 'fixture',apiRequest:(path,method,data)=>{
   if(path.startsWith('/api/v1/bookings?'))return pending(reads,{path})
   if(path.startsWith('/api/v1/notifications?'))return pending(notices,{path})
   if(path.endsWith('/cancel'))return pending(cancels,{path,method,data})
   if(path.startsWith('/api/v1/workspace/reminders?'))return Promise.resolve({reminders:[]})
   throw Error('unexpected API '+path)
  }}}
 const exports={};vm.runInNewContext(storeCode,{exports,require:id=>{assert.ok(id in modules,id);return modules[id]},console:{error(){},warn(){},info(){}},Date,setTimeout:timer,clearTimeout,process:{env:{TARO_ENV:'weapp'}}})
 const store=exports.usePincoStore;store.setState({userProfile:{user_id:'synthetic-user'},bookings:[bookingRow()],notifications:[bookingNotice('old-notice')]})
 return {store,reads,notices,creates,cancels,bootstraps, state:()=>store.getState(),refresh:()=>store.getState().refreshBookings(),create:()=>store.getState().createBookingOrder(bookingPayload),cancel:()=>store.getState().cancelBookingOrder('booking-a'),bootstrap:()=>store.getState().bootstrap()}
}
const bookingFlush=async()=>{await Promise.resolve();await Promise.resolve()}
test('actual booking store commits successful list before notice completes; notice failure retains existing notice',async()=>{
 const h=await bookingReadFixture(); const p=h.refresh();h.reads[0].resolve({bookings:[bookingRow('booking-a','confirmed')]});await bookingFlush();assert.equal(h.state().bookings[0].status_code,'confirmed');assert.equal(h.state().notifications[0].id,'old-notice');h.notices[0].reject(Error('offline'));await p;assert.equal(h.state().bookings[0].status_code,'confirmed');assert.equal(h.state().notifications[0].id,'old-notice')
})
test('actual booking store independent notice success and failed/malformed booking retain list',async()=>{
 const h=await bookingReadFixture();const p=h.refresh();const rejected=assert.rejects(p,/offline/);h.reads[0].reject(Error('offline'));h.notices[0].resolve({notifications:[bookingNotice('current-notice')]});await rejected;await bookingFlush();assert.equal(h.state().bookings[0].status_code,'intent_submitted');assert.equal(h.state().notifications[0].id,'current-notice');const next=h.refresh();const invalid=assert.rejects(next,/格式无效/);h.reads[1].resolve({});h.notices[1].resolve({notifications:[]});await invalid;assert.equal(h.state().bookings.length,1);assert.equal(h.state().notifications.length,0);const last=h.refresh();h.reads[2].resolve({bookings:[]});h.notices[2].resolve({notifications:[]});await last;assert.equal(h.state().bookings.length,0)
})
test('actual booking store late same-user older response cannot revert current status or notifications',async()=>{
 const h=await bookingReadFixture();const old=h.refresh(),latest=h.refresh();h.reads[1].resolve({bookings:[bookingRow('booking-a','confirmed')]});h.notices[1].resolve({notifications:[bookingNotice('new-notice')]});await latest;h.reads[0].resolve({bookings:[bookingRow()]});h.notices[0].resolve({notifications:[bookingNotice('stale-notice')]});await old;assert.equal(h.state().bookings[0].status_code,'confirmed');assert.equal(h.state().notifications[0].id,'new-notice')
})
test('actual booking store create and cancel preserve mutation result against old and in-flight lists',async()=>{
 const h=await bookingReadFixture();const old=h.refresh();const create=h.create();const during=h.refresh();h.creates[0].resolve({bookings:[bookingRow(),bookingRow('booking-new')],service_timeline:[]});await create;h.reads[0].resolve({bookings:[bookingRow()]});h.reads[1].resolve({bookings:[bookingRow()]});h.notices[0].resolve({notifications:[]});h.notices[1].resolve({notifications:[]});await Promise.all([old,during]);assert.equal(h.state().bookings.length,2)
 const stale=h.refresh();const cancel=h.cancel();h.cancels[0].resolve({booking:bookingRow('booking-a','cancelled')});await cancel;h.reads[2].resolve({bookings:[bookingRow(),bookingRow('booking-new')]});h.notices[2].resolve({notifications:[]});await stale;assert.equal(h.state().bookings[0].status_code,'cancelled');const latest=h.refresh();h.reads[3].resolve({bookings:[bookingRow('booking-a','cancelled'),bookingRow('booking-new','confirmed')]});h.notices[3].resolve({notifications:[bookingNotice('new-confirmation')]});await latest;assert.equal(h.state().bookings[1].status_code,'confirmed')
})
test('actual booking store older same-user bootstrap cannot overwrite newer appointment/notice snapshot',async()=>{
 const h=await bookingReadFixture();const boot=h.bootstrap();await bookingFlush();assert.equal(h.bootstraps.length,1);const r=h.refresh();h.reads[0].resolve({bookings:[bookingRow('booking-a','confirmed')]});h.notices[0].resolve({notifications:[bookingNotice('newer-notice')]});await r;h.bootstraps[0].resolve({user:{user_id:'synthetic-user'},messages:[],bookings:[bookingRow()],notifications:[bookingNotice('old-bootstrap-notice')],service_timeline:[],service_health:{online:true},workspace:{jobs:[]}});await boot;assert.equal(h.state().bookings[0].status_code,'confirmed');assert.equal(h.state().notifications[0].id,'newer-notice')
})
test('actual booking store failed cancellation can recover on next successful refresh',async()=>{
 const h=await bookingReadFixture();const cancel=h.cancel();const rejected=assert.rejects(cancel,/offline/);h.cancels[0].reject(Error('offline'));await rejected;const p=h.refresh();h.reads[0].resolve({bookings:[bookingRow('booking-a','confirmed')]});h.notices[0].resolve({notifications:[]});await p;assert.equal(h.state().bookings[0].status_code,'confirmed')
})

test('concurrent cold starts share a bounded bootstrap and acquire a new code for a gateway retry',async()=>{
  let n=0
  const h=await bookingReadFixture(async()=>({device_id:'same',code:'c'+(++n)}),fn=>fn())
  const p=h.bootstrap(),q=h.bootstrap()
  await bookingFlush()
  assert.equal(h.bootstraps.length,1)
  for(let i=0;i<3;i++){
    assert.equal(h.bootstraps[i].payload.code,'c'+(i+1))
    h.bootstraps[i].reject({statusCode:503})
    await new Promise(r=>setImmediate(r))
  }
  await Promise.all([p,q])
  assert.equal(h.bootstraps.length,3)
  assert.equal(h.state().serviceHealth.online,false)
})
test('bootstrap does not retry on auth errors, identity change, missing or reused login code',async()=>{
  for (const [statusCode,fresh] of [[401,{device_id:'same',code:'b'}],[503,{device_id:'other',code:'b'}],[503,{device_id:'same'}],[503,{device_id:'same',code:'a'}]]) {
    let n=0
    const h=await bookingReadFixture(async()=>++n===1?{device_id:'same',code:'a'}:fresh,fn=>fn())
    const p=h.bootstrap()
    await bookingFlush()
    h.bootstraps[0].reject({statusCode})
    await p
    assert.equal(h.bootstraps.length,1)
    assert.equal(n,statusCode===401?1:2)
  }
})
test('bootstrap recovers from a timeout on the same device without replaying chat or bookings',async()=>{
  let n=0
  const h=await bookingReadFixture(async()=>({device_id:'same',code:'n'+(++n)}),fn=>fn())
  const p=h.bootstrap()
  await bookingFlush()
  h.bootstraps[0].reject({errMsg:'request:fail timeout'})
  await new Promise(r=>setImmediate(r))
  assert.equal(h.bootstraps[1].payload.code,'n2')
  h.bootstraps[1].resolve({user:{user_id:'synthetic-user'},messages:[],bookings:[],notifications:[],service_timeline:[],service_health:{online:true},workspace:{jobs:[]}})
  await p
  assert.equal(h.state().serviceHealth.online,true)
  assert.equal(h.creates.length,0)
})


test('legacy search action reports safe static error without logging returned validation text',async()=>{
 const sentinel='SYNTHETIC_PRIVATE_STORE_INPUT'
 const h=harness({search:async()=>{throw Object.assign(Error(sentinel),{statusCode:422})}})
 const result=await h.getState().searchJobs('AI产品','上海')
 assert.equal(result.ok,false);assert.equal(result.errorMessage,'搜索失败，请稍后重试')
 assert.doesNotMatch(JSON.stringify(h.logs),new RegExp(sentinel));assert.doesNotMatch(JSON.stringify(h.toasts),new RegExp(sentinel))
})
