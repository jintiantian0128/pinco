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

function mount() {
  const requests = []
  const navigations = []
  const hooks = []
  const effects = []
  let hookIndex = 0
  const noop = () => {}
  const taro = {
    default: {
      request: options => new Promise((resolve, reject) => requests.push({ ...options, resolve, reject })),
      navigateTo: options => navigations.push(options.url),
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
    '@/store/usePincoStore': { usePincoStore: select => select({ userProfile: { user_id: 'test-user' } }) },
    '@/hooks/usePageAnalytics': { usePageAnalytics: noop },
    '@/utils/job-search': {},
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
      picker: nodes.find(node => node.type === 'Picker').props,
      click(label) {
        const button = nodes.find(node => node.text.trim() === label && node.props.onClick)
        assert.ok(button, label)
        return button.props.onClick()
      },
    }
  }
  return { requests, navigations, render }
}

function submitSearch(render) {
  render().click('上海')
  render().click('🏢 BOSS直聘')
  render().picker.onChange({ detail: { value: '4' } })
  render().textarea.onInput({ detail: { value: 'AI产品' } })
  return render().click('搜索')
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
    years_experience: 2, ignore_profile_years: false, refresh: false, limit: 30,
  })
  requests[0].resolve({ statusCode: 503, data: {} })
  await first
  assert.match(render().text, /搜索失败.*岗位搜索服务暂时不可用.*重试/)
  assert.doesNotMatch(render().text, /没有找到相关岗位/)
  assert.equal(render().textarea.value, 'AI产品')
  assert.equal(render().picker.value, 4)

  render().textarea.onInput({ detail: { value: '尚未提交的新关键词' } })
  const retry = render().click('重试')
  assert.deepEqual(requests[1].data, requests[0].data)
  assert.equal(render().textarea.value, 'AI产品')
  requests[1].reject({ errMsg: 'request:fail timeout' })
  await retry
  assert.match(render().text, /搜索失败.*请求超时.*重试/)
  assert.doesNotMatch(render().text, /没有找到相关岗位/)

  const recovery = render().click('重试')
  assert.deepEqual(requests[2].data, requests[0].data)
  requests[2].resolve({ statusCode: 200, data: { jobs: [fixtureJob] } })
  await recovery
  assert.match(render().text, /AI产品经理（合成岗位）.*合成来源/)
  assert.doesNotMatch(render().text, /搜索失败|没有找到相关岗位/)
  render().click('查看详情')
  assert.deepEqual(navigations, ['/pages/webview/index?url=' + encodeURIComponent(fixtureJob.url)])
})

test('public search retries keep refresh and show the empty state only after a successful response', async () => {
  const { render, requests } = mount()
  const first = submitSearch(render)
  requests[0].resolve({ statusCode: 200, data: { jobs: [] } })
  await first
  assert.match(render().text, /没有找到相关岗位.*试试换个关键词/)

  const refresh = render().click('候选以原页为准 · 点此补查公开搜索结果')
  assert.deepEqual(requests[1].data, { ...requests[0].data, refresh: true })
  requests[1].reject({ errMsg: 'request:fail network disconnected' })
  await refresh
  assert.match(render().text, /搜索失败.*网络连接异常.*重试/)
  assert.doesNotMatch(render().text, /没有找到相关岗位/)

  const retry = render().click('重试')
  assert.deepEqual(requests[2].data, requests[1].data)
  requests[2].resolve({ statusCode: 200, data: { jobs: [{ ...fixtureJob, verified_source: false }] } })
  await retry
  assert.match(render().text, /没有找到相关岗位.*试试换个关键词/)
  assert.doesNotMatch(render().text, /搜索失败|合成岗位/)
})

test('a late failure does not replace the result for a newer filter selection', async () => {
  const { render, requests } = mount()
  const first = submitSearch(render)
  render().click('北京')
  render()
  assert.equal(requests[1].data.city, '北京')
  requests[1].resolve({ statusCode: 200, data: { jobs: [fixtureJob] } })
  await new Promise(resolve => setImmediate(resolve))
  requests[0].resolve({ statusCode: 503, data: {} })
  await first
  assert.match(render().text, /AI产品经理（合成岗位）/)
  assert.doesNotMatch(render().text, /搜索失败/)
})
