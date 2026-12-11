import test from 'node:test'
import assert from 'node:assert/strict'

import { scopePromptSection, scopeShortLine } from '../host/scope.js'

test('the scope section declares authorized work without widening limits', () => {
  const text = scopePromptSection()
  assert.match(text, /任务性质与授权边界/)
  assert.match(text, /不要用空泛的安全话术/)
  assert.match(text, /真实边界不放宽/)
  assert.match(text, /未授权目标/)
})

test('the short line stays one sentence', () => {
  assert.equal(scopeShortLine().split('\n').length, 1)
  assert.match(scopeShortLine(), /授权范围/)
})