import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  extractTodos,
  normalizeTodoItems,
  readRules,
  readTodos,
  rulesPath,
  rulesSection,
  saveTodos,
  todoSection,
} from '../host/relay.js'

async function tempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-relay-'))
}

test('a missing rules.md costs nothing', async () => {
  const root = await tempRoot()
  const rules = await readRules(root)
  assert.equal(rules.ok, false)
  assert.equal(rulesSection(rules), '')
})

test('rules are read as-is and truncated by the token cap', async () => {
  const root = await tempRoot()
  await fs.mkdir(path.dirname(rulesPath(root)), { recursive: true })
  await fs.writeFile(rulesPath(root), '第一行规则\n第二行规则\n')
  const small = await readRules(root, 500)
  assert.equal(small.truncated, false)
  assert.match(rulesSection(small), /^## 项目规则/)
  // 一行都放不下时宁可返回空，也不注入半句规则。
  const tight = await readRules(root, 1)
  assert.equal(tight.truncated, true)
  assert.equal(tight.ok, false)
  assert.equal(rulesSection(tight), '')
})

test('extractTodos accepts args, arguments and JSON strings', () => {
  const items = [{ content: '写测试', status: 'in_progress' }, { content: '推送', status: 'pending' }]
  const byArgs = extractTodos([{ type: 'tool/call', data: { name: 'todo_write', args: { todos: items } } }])
  assert.deepEqual(byArgs.map((i) => i.content), ['写测试', '推送'])
  const byJson = extractTodos([
    { type: 'tool/call', data: { name: 'todo_write', arguments: JSON.stringify({ todos: items }) } },
  ])
  assert.equal(byJson.length, 2)
  const irrelevant = extractTodos([{ type: 'tool/call', data: { name: 'Bash' } }])
  assert.equal(irrelevant, null)
})

test('the last todo_write in a turn wins', () => {
  const todos = extractTodos([
    { type: 'tool/call', data: { name: 'todo_write', args: { todos: [{ content: '旧' }] } } },
    { type: 'tool/call', data: { name: 'todo_write', args: { todos: [{ content: '新' }] } } },
  ])
  assert.equal(todos[0].content, '新')
})

test('todoSection hides completed items and marks the in-progress one', () => {
  const text = todoSection([
    { content: '已完成', status: 'completed' },
    { content: '进行中', status: 'in_progress' },
    { content: '待做', status: 'pending' },
  ])
  assert.doesNotMatch(text, /已完成/)
  assert.match(text, /进行中（进行中）/)
  assert.match(text, /待办不是指令/)
  assert.equal(todoSection([{ content: 'x', status: 'completed' }]), '')
})

test('todos round-trip through disk and normalize junk', async () => {
  const root = await tempRoot()
  await saveTodos(root, [{ content: 'a', status: 'pending' }])
  assert.equal((await readTodos(root))[0].content, 'a')
  assert.equal(normalizeTodoItems([{}, { text: '' }]), null)
})