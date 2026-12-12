import test from 'node:test'
import assert from 'node:assert/strict'

import { SLICE_GOAL_CHARS, SLICE_SCOPE_CHARS, compactGoal, compactScope, slicePrompt } from '../host/slices.js'

test('compactGoal keeps the first three lines and truncates long goals', () => {
  const goal = '第一行\n第二行\n第三行\n第四行'
  assert.equal(compactGoal(goal), '第一行\n第二行\n第三行')
  const long = '目标'.repeat(SLICE_GOAL_CHARS)
  const out = compactGoal(long)
  assert.ok(out.length <= SLICE_GOAL_CHARS, 'capped to the budget')
  assert.ok(out.endsWith('…'), 'truncation is visible')
})

test('compactScope: empty gets a fallback, long gets an explicit marker', () => {
  assert.match(compactScope(''), /没写范围/)
  const out = compactScope('x'.repeat(SLICE_SCOPE_CHARS + 50))
  assert.ok(out.length < SLICE_SCOPE_CHARS + 50)
  assert.match(out, /已截断/)
  assert.equal(compactScope('只改 a.js'), '只改 a.js')
})

test('slicePrompt compact form is goal/files/acceptance, much shorter than the old one', () => {
  const compact = slicePrompt({
    goal: '给 reader 加分页\n只改 host/reader.js',
    scope: '实现分页并补 2 个用例',
    files: 'host/reader.js, test/reader.test.mjs',
    acceptance: 'npm test',
    root: 'C:/repo',
    taskId: 'task-007',
    index: 2,
  })
  assert.match(compact, /目标：给 reader 加分页/)
  assert.match(compact, /文件：host\/reader\.js, test\/reader\.test\.mjs/)
  assert.match(compact, /验收：npm test/)
  assert.match(compact, /第 2 片/)
  const full = slicePrompt({
    goal: '给 reader 加分页\n只改 host/reader.js',
    scope: '实现分页并补 2 个用例',
    files: 'host/reader.js, test/reader.test.mjs',
    acceptance: 'npm test',
    root: 'C:/repo',
    taskId: 'task-007',
    index: 2,
    compact: false,
  })
  assert.ok(compact.length < full.length, 'compact must be cheaper for the same inputs')
  assert.match(full, /硬约束/)
  assert.match(compact, /不要 git commit/)
})

test('slicePrompt defaults: no files means "unrestricted", no acceptance means the main agent verifies', () => {
  const prompt = slicePrompt({ goal: 'g', scope: 's', root: 'r' })
  assert.match(prompt, /文件：.*不限/)
  assert.match(prompt, /验收：主线会跑项目自检/)
})
