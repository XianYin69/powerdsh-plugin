/** Deterministic model-free compression: same input -> same output, and idempotent. */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { compressText, formatDirectoryEntry, lineShape, splitCount } from '../host/compress.js'

describe('compressText', () => {
  test('folds blank runs and identical lines', () => {
    const input = ['alpha', '', '', '', 'beta', 'beta', 'beta', 'gamma'].join('\n')
    const { text, stats } = compressText(input)
    assert.equal(text, ['alpha', '', 'beta (×3)', 'gamma'].join('\n'))
    assert.equal(stats.blanks, 2)
    assert.equal(stats.duplicates, 2)
    assert.ok(stats.savedChars > 0)
    assert.ok(stats.ratio < 1)
  })

  test('folds same-shape log lines keeping the first as the sample', () => {
    const input = ['build ok /tmp/a-1', 'build ok /tmp/a-2', 'build ok /tmp/a-3', 'build ok /tmp/a-4'].join('\n')
    const { text, stats } = compressText(input)
    assert.equal(text, 'build ok /tmp/a-1 (×4)')
    assert.equal(stats.folds, 3)
  })

  test('never touches code fences', () => {
    const fence = ['\u0060\u0060\u0060', 'a', 'a', 'a', '', '', '\u0060\u0060\u0060'].join('\n')
    const { text } = compressText(`head\n\n\n${fence}\n\n\ntail`)
    assert.ok(text.includes(fence), 'fence body is byte-identical')
    assert.ok(!text.includes('head\n\n\n'), 'blank runs outside the fence are still folded')
  })

  test('is deterministic and idempotent', () => {
    const input = ['x', 'x', 'x', '', '', 'y 1', 'y 2', 'y 3'].join('\n')
    const once = compressText(input)
    assert.equal(compressText(input).text, once.text, 'same input -> same output')
    assert.equal(compressText(once.text).text, once.text, 'idempotent')
  })

  test('returns the original when compression does not help', () => {
    const input = 'a\nb\nc'
    const { text, stats } = compressText(input)
    assert.equal(text, input)
    assert.equal(stats.savedChars, 0)
    assert.equal(stats.ratio, 1)
  })

  test('normalizes CRLF and trailing spaces before comparing', () => {
    const { text } = compressText('a  \r\na  \r\na  ')
    assert.equal(text, 'a (×3)')
  })
})

describe('splitCount / lineShape', () => {
  test('splits an existing count marker', () => {
    assert.deepEqual(splitCount('warn: retry (×12)'), { body: 'warn: retry', count: 12 })
    assert.deepEqual(splitCount('plain'), { body: 'plain', count: 1 })
    assert.deepEqual(splitCount('keep (×1)'), { body: 'keep', count: 1 })
  })

  test('masks volatile parts', () => {
    assert.equal(lineShape('loaded 42 items in 7ms'), lineShape('loaded 9 items in 3ms'))
    assert.equal(lineShape('sha 0123456789abcdef ok'), lineShape('sha fedcba9876543210 ok'))
    assert.notEqual(lineShape('loaded 1 items'), lineShape('saved 1 items'))
  })
})

describe('formatDirectoryEntry', () => {
  const summary = '这是一段很长的摘要文本'.repeat(4)
  const entry = { id: '2026-12-10-x', title: '标题 带  多余空白', summary, tags: ['a', 'b'] }

  test('full form keeps tags and the whole summary', () => {
    assert.equal(formatDirectoryEntry(entry), `- [2026-12-10-x] 标题 带 多余空白 — ${summary} (a, b)`)
  })

  test('an empty title leaves a single line, not a double space', () => {
    // The id already carries the title for generated ids; dropping the title must
    // not leave "- [id]  — summary".
    assert.equal(
      formatDirectoryEntry({ id: '2026-12-12-x', title: '', summary: '摘要' }, { compact: true, summaryChars: 20 }),
      '- [2026-12-12-x] — 摘要',
    )
  })

  test('compact form drops tags and truncates the summary', () => {
    const line = formatDirectoryEntry(entry, { compact: true, summaryChars: 20 })
    assert.match(line, /^- \[2026-12-10-x\] 标题 带 多余空白 — /)
    assert.ok(line.endsWith('…'), 'truncated with an ellipsis')
    assert.ok(!line.includes(summary))
    assert.ok(!line.includes('(a, b)'))
    assert.ok(line.length < formatDirectoryEntry(entry).length)
  })
})
