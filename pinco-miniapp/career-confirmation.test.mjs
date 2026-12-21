import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'

const source = fs.readFileSync(new URL('./src/pages/career/index.tsx', import.meta.url), 'utf8')
const start = source.indexOf('const continueAgentTask = ')
const end = source.indexOf('\n  }', start) + 4
const js = ts.transpile(source.slice(start, end), { target: ts.ScriptTarget.ES2020 })
const bind = new Function('Taro', 'seedConversation', js + '\nreturn continueAgentTask')
const task = { title: '岗位推荐', type: 'job_recommendation', status: 'awaiting_confirmation', plan_code: 'ff00ff00', steps: [{title: '查询上海岗位'}] }

for (const confirm of [false, true]) {
  test('workspace approval ' + (confirm ? 'sends only the reviewed plan' : 'cancel sends nothing'), async () => {
    const events = []
    const act = bind({
      showModal: async opts => {
        assert.match(opts.content, /查询上海岗位/)
        events.push('modal')
        return {confirm}
      },
      switchTab: () => events.push('navigate')
    }, (_, prompt) => events.push(prompt))
    await act(task)
    assert.deepEqual(events, confirm ? ['modal', 'navigate', '确认开始（计划 ff00ff00）'] : ['modal'])
  })
}
