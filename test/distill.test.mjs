/**
 * Optional LLM distillation: the prompt it sends and what it accepts back.
 *
 * The model call itself is not exercised here (it costs money and the live route
 * varies); the fake-llm wiring test lives in surface.test.mjs.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { buildDistillPrompt, parseDistilledNodes } from '../host/distill.js'
import { cleanupAll } from './helpers.mjs'

after(cleanupAll)

describe('buildDistillPrompt', () => {
  test('asks for Chinese JSON in the system prompt', () => {
    const prompt = buildDistillPrompt({ task: { id: 'task-001', goal: '接入支付' }, summary: '完成', journal: '' })
    assert.match(prompt.system, /中文/)
    assert.match(prompt.system, /只输出 JSON 数组/)
    assert.equal(prompt.messages.length, 1)
    assert.equal(prompt.messages[0].role, 'user')
    assert.equal(prompt.messages[0].content[0].type, 'text')
  })

  test('carries the task, the goal, the conclusion and the journal', () => {
    const text = buildDistillPrompt({ task: { id: 'task-007', goal: '重构索引' }, summary: '索引改成派生', journal: '用户：怎么做\n助手：先看 buildIndex' })
      .messages[0].content[0].text
    assert.match(text, /task-007/)
    assert.match(text, /重构索引/)
    assert.match(text, /索引改成派生/)
    assert.match(text, /buildIndex/)
  })

  test('missing pieces degrade instead of throwing', () => {
    const text = buildDistillPrompt({}).messages[0].content[0].text
    assert.match(text, /（未填写目标）/)
    assert.match(text, /（未填写）/)
    assert.match(text, /（没有流水）/)
  })

  test('a huge journal is truncated with a marker', () => {
    const text = buildDistillPrompt({ task: { id: 't' }, journal: 'x'.repeat(9000) }).messages[0].content[0].text
    assert.match(text, /流水过长，已截断/)
    assert.ok(text.length < 9000)
  })
})

describe('parseDistilledNodes', () => {
  test('accepts a plain array', () => {
    const nodes = parseDistilledNodes('[{"title":"甲","summary":"乙","tags":["a"],"body":"细节"}]')
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].title, '甲')
    assert.deepEqual(nodes[0].tags, ['a'])
  })

  test('accepts fenced and prose-wrapped replies', () => {
    const fenced = parseDistilledNodes('```json\n[{"title":"甲","summary":"乙"}]\n```')
    assert.equal(fenced.length, 1)
    const prose = parseDistilledNodes('好的，蒸馏如下：\n[{"title":"甲","summary":"乙"}]\n以上。')
    assert.equal(prose.length, 1)
  })

  test('drops entries without a title or summary, and caps the count', () => {
    assert.deepEqual(parseDistilledNodes('[{"title":"","summary":"x"},{"title":"y"},{"summary":"z"}]'), [])
    const many = JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ title: `t${i}`, summary: `s${i}` })))
    assert.equal(parseDistilledNodes(many).length, 4, 'default cap')
    assert.equal(parseDistilledNodes(many, { max: 2 }).length, 2)
  })

  test('trims fields and normalises tags', () => {
    const [node] = parseDistilledNodes('[{"title":"  标题   带空格 ","summary":" 一句 \\n 结论 ","tags":"甲, 乙，丙, 丁","body":" x "}]')
    assert.equal(node.title, '标题 带空格')
    assert.equal(node.summary, '一句 结论')
    assert.deepEqual(node.tags, ['甲', '乙', '丙'], 'comma and CJK-comma split, capped at 3')
    assert.equal(node.body, 'x')
  })

  test('garbage in, empty out', () => {
    for (const value of ['', 'null', 'not json', '{"title":"x"}', undefined, '[]']) {
      assert.deepEqual(parseDistilledNodes(value), [], `input ${JSON.stringify(value)}`)
    }
  })
})
