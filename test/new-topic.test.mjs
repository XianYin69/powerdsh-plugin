import assert from 'node:assert/strict'
import test from 'node:test'

import { isNewTopic } from '../host/similarity.js'
import { realUserText, renderTurn } from '../host/surface.js'

test('零分词重合判成新任务，有重合就不是', () => {
  assert.equal(isNewTopic('改一下登录页的按钮颜色', '今天天气怎么样'), true)
  assert.equal(isNewTopic('把登录页按钮改绿', '登录页按钮再大一点'), false)
  assert.equal(isNewTopic('继续', ''), false)
})

test('realUserText 只取真实用户指令，忽略自动续推', () => {
  const md = renderTurn({
    turn: 3,
    reason: 'completed',
    events: [
      { type: 'user/message', data: { content: [{ type: 'text', text: '改一下登录页的按钮颜色' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的' }] } } },
    ],
  })
  assert.equal(realUserText(md), '改一下登录页的按钮颜色')

  const auto = renderTurn({
    turn: 4,
    reason: 'completed',
    events: [
      { type: 'user/message', data: { source: { kind: 'powerdsh' }, content: [{ type: 'text', text: '请继续推进' }] } },
    ],
  })
  assert.equal(realUserText(auto), '')
})
