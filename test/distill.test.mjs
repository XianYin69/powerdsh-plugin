/**
 * Optional LLM distillation: the prompt it sends and what it accepts back.
 *
 * The model call itself is not exercised here (it costs money and the live route
 * varies); the fake-llm wiring test lives in surface.test.mjs.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { buildDistillPrompt, mechanicalJournalNodes, mechanicalTurnNode, parseDistilledNodes, splitJournalTurns } from '../host/distill.js'
import { renderTurn } from '../host/surface.js'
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
describe('mechanicalTurnNode', () => {
  const turn = [
    '### 第 3 轮 · 2026-12-10T20:00:00.000Z · completed',
    '',
    '**用户**：',
    '',
    '把反思蒸馏改成机械优先',
    '',
    '**助手**：',
    '',
    '先看 host/memory.js 里的 distillTurnNow。',
    '',
    '```',
    'npm test',
    '```',
    '',
    '结论：mechanicalFirst 时不调模型。',
    '',
    '工具：read_file, edit_file',
  ].join('\n')

  test('harvests files, commands and conclusions into facts', () => {
    const node = mechanicalTurnNode({ markdown: turn, fallbackTitle: '反思：机械优先' })
    assert.equal(node.title, '反思：机械优先')
    assert.equal(node.asked, '把反思蒸馏改成机械优先')
    assert.ok(node.facts.some((fact) => fact.startsWith('文件 ') && fact.includes('host/memory.js')), 'file fact')
    assert.ok(node.facts.some((fact) => fact.startsWith('命令 ') && fact.includes('npm test')), 'command fact')
    assert.ok(node.facts.some((fact) => fact.startsWith('结论 ')), 'conclusion fact')
    assert.match(node.body, /## 用户诉求/)
    assert.match(node.body, /## 抽取到的事实/)
    assert.match(node.body, /## 本轮回复/)
    assert.match(node.body, /工具：read_file, edit_file/)
    assert.deepEqual(node.tags, ['反思', '未完成'])
  })

  test('a prose-only turn produces no action facts', () => {
    const node = mechanicalTurnNode({ markdown: ['### 第 1 轮 · X · question', '', '**用户**：', '', '这个方案行不行？', '', '**助手**：', '', '要不要我接着做？'].join('\n') })
    assert.deepEqual(node.facts, [])
    assert.match(node.title, /^反思：/)
    assert.match(node.body, /## 用户诉求/)
  })

  test('URLs are not mistaken for local paths', () => {
    const node = mechanicalTurnNode({ markdown: '**助手**：见 https://example.com/docs/a.md 与 https://x.io/b/c.js' })
    assert.deepEqual(node.facts, [])
  })

  test('errors are harvested, and the body respects maxBody', () => {
    const errors = mechanicalTurnNode({ markdown: '**助手**：\n\nTypeError: x is not a function' })
    assert.ok(errors.facts.some((fact) => fact.startsWith('错误 ') && fact.includes('TypeError')))
    const short = mechanicalTurnNode({ markdown: `**助手**：\n\n${'x'.repeat(500)}`, maxBody: 60 })
    assert.equal(short.body.length, 60)
  })
  test('works on the real renderTurn output (files, errors, conclusions)', () => {
    const events = [
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把反思蒸馏改成机械优先' }] } },
      {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '改了 host/memory.js。\n\nTypeError: x is not a function\n\n结论：有事实就不调模型。' }] } },
      },
      { type: 'tool/call', data: { name: 'edit_file' } },
    ]
    const markdown = renderTurn({ turn: 3, reason: 'question', at: '2026-12-10T20:00:00.000Z', events })
    const node = mechanicalTurnNode({ markdown, fallbackTitle: '反思：机械优先' })
    assert.match(markdown, /\*\*用户\*\*：/)
    assert.match(markdown, /工具：edit_file/)
    assert.equal(node.asked, '把反思蒸馏改成机械优先')
    assert.ok(node.facts.some((fact) => fact.startsWith('文件 ') && fact.includes('host/memory.js')), 'file fact')
    assert.ok(node.facts.some((fact) => fact.startsWith('错误 ') && fact.includes('TypeError')), 'error fact')
    assert.ok(node.facts.some((fact) => fact.startsWith('结论 ')), 'conclusion fact')
    assert.match(node.body, /## 用户诉求/)
  })
})

describe('mechanicalJournalNodes (到线蒸馏：整份流水机械抽取)', () => {
  const journal = [
    '# Journal task-001',
    '',
    '### 第 1 轮 · 2026-12-07T00:00:00.000Z · completed',
    '',
    '**用户**：',
    '',
    '先聊聊这个需求',
    '',
    '### 第 2 轮 · 2026-12-07T00:10:00.000Z · completed',
    '',
    '**用户**：',
    '',
    '把登录接口的失败路径补上测试',
    '',
    '**助手**：',
    '',
    '改了 test/login.test.mjs',
    '',
    '报错 TypeError: x is not a function。',
    '',
    '### 第 3 轮 · 2026-12-07T00:20:00.000Z · completed',
    '',
    '**用户**：',
    '',
    '超时也要修',
    '',
    '**助手**：',
    '',
    '改了 host/session.js，决定改用 AbortController',
    '',
  ].join('\n')

  test('splits the journal into turns and drops the file head', () => {
    const turns = splitJournalTurns(journal)
    assert.equal(turns.length, 3)
    assert.match(turns[1].markdown, /登录接口/)
    assert.ok(!/^# Journal/m.test(turns[0].markdown))
  })

  test('one node per actionable turn, newest first, prose-only turns skipped', () => {
    const nodes = mechanicalJournalNodes(journal)
    assert.equal(nodes.length, 2, '第 1 轮是纯讨论，没有事实可捞')
    assert.match(nodes[0].title, /中途蒸馏：第 3 轮/)
    assert.match(nodes[1].title, /中途蒸馏：第 2 轮/)
    assert.deepEqual(nodes[0].tags, ['中途蒸馏'])
    assert.match(nodes[0].body, /文件 host\/session\.js/)
    assert.match(nodes[1].body, /文件 test\/login\.test\.mjs/)
  })

  test('caps at max and honours minFacts', () => {
    assert.equal(mechanicalJournalNodes(journal, { max: 1 }).length, 1)
    assert.equal(mechanicalJournalNodes(journal, { minFacts: 5 }).length, 0)
  })

  test('titles are stable, so re-distilling overwrites instead of piling up', () => {
    assert.deepEqual(mechanicalJournalNodes(journal).map((n) => n.title), mechanicalJournalNodes(journal).map((n) => n.title))
  })

  test('a journal with no turn headers yields nothing', () => {
    assert.deepEqual(mechanicalJournalNodes('# Journal\n\n没有轮次'), [])
  })
})

  
