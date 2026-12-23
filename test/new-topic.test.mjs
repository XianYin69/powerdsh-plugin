import assert from 'node:assert/strict'
import test from 'node:test'

import { isNewTopic } from '../host/similarity.js'
import { isActionableTaskGoal, looksLikeShellPaste, realUserText, renderTurn, taskGoalFromUserText } from '../host/surface.js'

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

test('taskGoalFromUserText：跳过终端提示符与命令，取中文信息量最大的那行', () => {
  const paste = [
    '╭─ethanyan@ThinkPad ~',
    '╰─❯ npm search powerdsh',
    'powerdsh',
    'Version 0.5.4 published 2026-12-22 by ethanyan123',
    'https://npm.im/powerdsh 怎么还是旧版本',
  ].join('\n')
  assert.equal(taskGoalFromUserText(paste), 'https://npm.im/powerdsh 怎么还是旧版本')
  assert.equal(taskGoalFromUserText('╭─x@y ~\n╰─❯ ls'), '', '纯 shell 会话没有目标')
  assert.equal(taskGoalFromUserText('把设置页的音效开关加上'), '把设置页的音效开关加上')
})

test('looksLikeShellPaste 只认终端会话，正常指令不误伤', () => {
  assert.equal(looksLikeShellPaste('╭─ethanyan@ThinkPad ~\n╰─❯ npm search powerdsh'), true)
  assert.equal(looksLikeShellPaste('把设置页的音效开关加上'), false)
})

test('isActionableTaskGoal：纯提问/抱怨不算任务，动手指令才算', () => {
  assert.equal(isActionableTaskGoal('怎么还是旧版本'), false)
  assert.equal(isActionableTaskGoal('为什么会这样'), false)
  assert.equal(isActionableTaskGoal('把设置页的音效开关加上'), true)
  assert.equal(isActionableTaskGoal('修复收尾失败'), true)
  assert.equal(isActionableTaskGoal(''), false)
})
