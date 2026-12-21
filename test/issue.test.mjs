/**
 * pdsh_issue：提问落盘、回答、关闭、列表。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { answerIssue, closeIssue, createIssue, getIssue, listIssues, optionText } from '../host/issue.js'
import { makeRepo } from './helpers.mjs'

describe('pdsh_issue', () => {
  test('optionText 把对象选项转成文本，绝不产出 [object Object]', async () => {
    assert.equal(optionText({ label: 'A. 原生重写' }), 'A. 原生重写')
    assert.equal(optionText({ text: 'B. 内嵌网页' }), 'B. 内嵌网页')
    assert.equal(optionText({ title: 'C' }), 'C')
    assert.equal(optionText({ name: 'D' }), 'D')
    assert.equal(optionText({ value: 'E' }), 'E')
    assert.equal(optionText({ foo: 'bar' }), '', '取不到文本字段就丢掉')
    assert.equal(optionText('  F  '), 'F')
    assert.equal(optionText(42), '42')
  })

  test('ask 的对象选项不写成 [object Object]', async () => {
    const { root } = await makeRepo({ name: 'issue-obj-options' })
    const made = await createIssue(root, {
      title: '选方案',
      question: '？',
      options: [{ label: 'A. 原生重写' }, { label: 'B. 内嵌网页' }, { foo: 'bar' }, '[object Object]'],
    })
    assert.deepEqual(made.issue.options, ['A. 原生重写', 'B. 内嵌网页'])
  })
  test('ask 落盘为 open，带标题/问题/选项', async () => {
    const { root } = await makeRepo({ name: 'issue-ask' })
    const made = await createIssue(root, { title: '选方案', question: '用 A 还是 B？', options: ['A', 'B'], context: '成本不同' })
    assert.equal(made.ok, true)
    assert.equal(made.issue.status, 'open')
    assert.deepEqual(made.issue.options, ['A', 'B'])
    const got = await getIssue(root, made.issue.id)
    assert.equal(got.issue.question, '用 A 还是 B？')
  })

  test('answer 记录答案与选项，重复回答被拒', async () => {
    const { root } = await makeRepo({ name: 'issue-answer' })
    const made = await createIssue(root, { title: '拍板', question: '？' })
    const answered = await answerIssue(root, made.issue.id, { answer: 'A', option: 'A' })
    assert.equal(answered.ok, true)
    assert.equal(answered.issue.status, 'answered')
    assert.equal(answered.issue.option, 'A')
    const again = await answerIssue(root, made.issue.id, { answer: 'B' })
    assert.equal(again.ok, false)
  })

  test('close 只关已答的题；list 按状态过滤', async () => {
    const { root } = await makeRepo({ name: 'issue-close' })
    const a = await createIssue(root, { title: '甲', question: '？' })
    const b = await createIssue(root, { title: '乙', question: '？' })
    const earlyClose = await closeIssue(root, a.issue.id)
    assert.equal(earlyClose.ok, false, '未回答不能关')
    await answerIssue(root, a.issue.id, { answer: '好' })
    assert.equal((await closeIssue(root, a.issue.id)).ok, true)
    const open = await listIssues(root, { status: 'open' })
    assert.ok(open.issues.some((item) => item.id === b.issue.id))
    assert.ok(!open.issues.some((item) => item.id === a.issue.id))
  })

  test('缺答案时 answer 拒绝', async () => {
    const { root } = await makeRepo({ name: 'issue-noanswer' })
    const made = await createIssue(root, { title: '空', question: '？' })
    assert.equal((await answerIssue(root, made.issue.id, {})).ok, false)
  })
})
