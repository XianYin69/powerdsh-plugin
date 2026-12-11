import assert from 'node:assert/strict'
import test from 'node:test'
import { dedupeByTitle, estimateDirectoryTokens, slimDirectory, titleKey } from '../host/slim.js'

test('titleKey 去掉日期前缀与标点，用来判同标题', () => {
  assert.equal(titleKey('2026-12-11 反思-没有开任务的会话'), titleKey('反思 没有开任务的会话'))
  assert.equal(titleKey('2026-12-10-重启核验'), '重启核验')
})

test('同标题只留最先出现的那条（近期在前）', () => {
  const kept = dedupeByTitle([
    { id: 'new', title: '2026-12-11 反思' },
    { id: 'old', title: '2026-12-10 反思' },
    { id: 'other', title: '别的' },
  ])
  assert.deepEqual(kept.map((e) => e.id), ['new', 'other'])
})

test('slimDirectory 如实报告少了几条', () => {
  const result = slimDirectory(
    [{ id: '1', title: 'A' }, { id: '2', title: 'A' }, { id: '3', title: 'B' }, { id: '4', title: 'C' }],
    { maxEntries: 2 },
  )
  assert.deepEqual(result.entries.map((e) => e.id), ['1', '3'])
  assert.equal(result.deduped, 1)
  assert.equal(result.dropped, 2)
})

test('空输入不炸，且结果确定（同输入同输出）', () => {
  assert.deepEqual(slimDirectory([]), { entries: [], dropped: 0, deduped: 0 })
  const input = [{ id: '1', title: 'A' }, { id: '2', title: 'A' }]
  assert.deepEqual(slimDirectory(input), slimDirectory(input))
})

test('estimateDirectoryTokens 随内容增长', () => {
  assert.equal(estimateDirectoryTokens([]), 0)
  assert.ok(estimateDirectoryTokens(['- [a] 很长很长的一行标题']) > 0)
})
