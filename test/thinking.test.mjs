import test from 'node:test'
import assert from 'node:assert/strict'

import { thinkingPromptSection, thinkingShare, thinkingShortLine } from '../host/thinking.js'

test('the section states the anti-repetition rules', () => {
  const text = thinkingPromptSection()
  assert.match(text, /简化思考（默认开）/)
  assert.match(text, /已经有结论就停/)
  assert.match(text, /不重复推理/)
  assert.match(text, /安全警告与不可逆操作的确认照常给/)
})

test('the short line is one sentence and still forbids spinning', () => {
  assert.match(thinkingShortLine(), /思考要短/)
  assert.equal(thinkingShortLine().split('\n').length, 1)
})

test('thinkingShare is null without reasoning tokens and a ratio with them', () => {
  assert.equal(thinkingShare(0, 100), null)
  assert.equal(thinkingShare(100, 0), 1)
  assert.equal(thinkingShare(50, 50), 0.5)
  assert.equal(thinkingShare(null, null), null)
})