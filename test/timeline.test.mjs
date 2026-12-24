/**
 * 过程时间线（host/timeline.js）：只追加、可过滤、脱敏、有上限。
 *
 * 测的是契约：
 *   1) 追加顺序与 seq 单调递增，并发 append 不丢事件、不撞 seq；
 *   2) 按天 / 日期区间 / 类型 / 任务 / 会话 / 游标过滤；
 *   3) 写盘前脱敏，读回再过一遍，磁盘上不留密钥明文；
 *   4) 单条字段与文件行数都有上限，坏 JSON 行不把整条线弄挂；
 *   5) timelineDigest 给机械可复核的计数与关键事件。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  MAX_DETAIL_CHARS,
  MAX_EVENTS,
  MAX_SUMMARY_CHARS,
  appendEvent,
  lastDaysRange,
  normalizeEvent,
  readTimeline,
  redactText,
  timelineDigest,
  timelinePath,
} from '../host/timeline.js'
import { cleanupAll, isolateHome, tmpDir } from './helpers.mjs'

let home
let root
before(async () => {
  home = await isolateHome()
  root = await tmpDir('pdsh-tl-root-')
})
after(cleanupAll)

describe('timeline', () => {
  test('appendEvent supports object and (kind, summary) forms with monotonic seq', async () => {
    const file = path.join(await tmpDir('pdsh-tl-'), 'tl.jsonl')
    const a = await appendEvent({ kind: 'task-start', summary: '开始 task-013', task: 'task-013' }, { path: file, task: 'task-013' })
    const b = await appendEvent('file-edit', '改了 host/timeline.js', { path: file, task: 'task-013' })
    assert.equal(a.seq, 1)
    assert.equal(b.seq, 2)
    assert.equal(a.day, a.at.slice(0, 10))
    assert.equal(b.kind, 'file-edit')
    assert.equal(b.task, 'task-013')
    assert.equal((await readTimeline({ path: file, limit: 1 })).events[0].task, 'task-013')
    const { events, total, latestSeq } = await readTimeline({ path: file })
    assert.deepEqual(events.map((e) => e.seq), [1, 2])
    assert.equal(total, 2)
    assert.equal(latestSeq, 2)
  })

  test('filters by day, range, kind, task, session and after cursor', async () => {
    const file = path.join(await tmpDir('pdsh-tl-'), 'tl.jsonl')
    const rows = [
      { kind: 'task-start', summary: '第一天开始', at: '2026-12-20T01:00:00.000Z', task: 't1', session: 's1' },
      { kind: 'file-edit', summary: '第一天改文件', at: '2026-12-20T10:00:00.000Z', task: 't1', session: 's1' },
      { kind: 'error', summary: '第二天报错', at: '2026-12-21T09:00:00.000Z', task: 't2', session: 's2' },
      { kind: 'error', summary: '第三天报错', at: '2026-12-22T09:00:00.000Z', task: 't2', session: 's2' },
    ]
    for (const row of rows) await appendEvent(row, { path: file })

    assert.equal((await readTimeline({ path: file, day: '2026-12-20' })).total, 2)
    assert.equal((await readTimeline({ path: file, from: '2026-12-21', to: '2026-12-22' })).total, 2)
    assert.deepEqual((await readTimeline({ path: file, kind: 'error' })).events.map((e) => e.summary), ['第二天报错', '第三天报错'])
    assert.deepEqual((await readTimeline({ path: file, kinds: ['task-start', 'error'] })).events.map((e) => e.kind), ['task-start', 'error', 'error'])
    assert.equal((await readTimeline({ path: file, task: 't1' })).total, 2)
    assert.equal((await readTimeline({ path: file, session: 's2' })).total, 2)
    assert.equal((await readTimeline({ path: file, after: 2 })).events.length, 2)
    assert.deepEqual((await readTimeline({ path: file, limit: 2, offset: 1 })).events.map((e) => e.seq), [2, 3])
  })

  test('redacts secrets on write and on read, including home paths', async () => {
    const file = path.join(await tmpDir('pdsh-tl-'), 'tl.jsonl')
    const sample = [
      `export OPENAI_API_KEY=sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345`,
      `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnop`,
      `password="hunter2verysecret"`,
      `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----`,
      `cwd=${home}/secret-project`,
    ].join(' | ')
    const event = await appendEvent({ kind: 'command', summary: '跑了一条命令', detail: sample, meta: { env: 'password=supersecret' } }, { path: file, home })
    const raw = await fs.readFile(file, 'utf8')
    assert.ok(!raw.includes('sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'), 'api key must not hit disk')
    assert.ok(!raw.includes('eyJhbGciOiJIUzI1NiJ9.abcdefghijklmnop'), 'bearer token must not hit disk')
    assert.ok(!raw.includes('hunter2verysecret'), 'password must not hit disk')
    assert.ok(!raw.includes('MIIEowIBAAKCAQEA'), 'private key body must not hit disk')
    assert.ok(!raw.includes(`${home}/secret-project`), 'home path must not hit disk')
    assert.ok(!raw.includes('supersecret'), 'meta values must be redacted too')
    assert.ok(raw.includes('[REDACTED]'))
    assert.match(raw, /~\/secret-project/)
    assert.equal(event.summary, '跑了一条命令')
    const read = await readTimeline({ path: file })
    assert.equal(read.events.length, 1)
    assert.ok(!JSON.stringify(read.events).includes('hunter2verysecret'))
    assert.ok(redactText('token=ghs_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345').includes('[REDACTED]'))
  })

  test('caps field lengths and total lines, keeping the newest events in order', async () => {
    const file = path.join(await tmpDir('pdsh-tl-'), 'tl.jsonl')
    const long = await appendEvent(
      { kind: 'note', summary: 'x'.repeat(1000), detail: 'y'.repeat(5000), meta: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'z'.repeat(400)])) },
      { path: file, home },
    )
    assert.equal(long.summary.length, MAX_SUMMARY_CHARS)
    assert.ok(long.detail.length <= MAX_DETAIL_CHARS)
    assert.equal(Object.keys(long.meta).length, 16)
    assert.equal(long.seq, 1)

    for (let i = 0; i < MAX_EVENTS + 25; i += 1) {
      await appendEvent({ kind: 'note', summary: `event-${i}` }, { path: file })
    }
    const { events, total } = await readTimeline({ path: file, limit: MAX_EVENTS + 10 })
    assert.equal(total, MAX_EVENTS)
    assert.equal(events.length, MAX_EVENTS)
    assert.equal(events.at(-1).summary, `event-${MAX_EVENTS + 24}`)
    assert.equal(events[0].seq, 27, 'oldest events are dropped, seq keeps increasing')
    for (let i = 1; i < events.length; i += 1) assert.equal(events[i].seq, events[i - 1].seq + 1)
  })

  test('normalizeEvent rejects bad values and a corrupt ledger line is skipped', async () => {
    assert.equal(normalizeEvent(null), null)
    assert.equal(normalizeEvent({ kind: 'BAD KIND', summary: 'x' }), null)
    assert.equal(normalizeEvent({ kind: 'note', summary: '   ' }), null)
    assert.equal(await appendEvent({ kind: 'note', summary: '' }, { path: path.join(await tmpDir('pdsh-tl-'), 'x.jsonl') }), null)

    const file = path.join(await tmpDir('pdsh-tl-'), 'tl.jsonl')
    await fs.writeFile(file, [
      'not json at all',
      JSON.stringify({ kind: 'note', summary: '好行' }),
      JSON.stringify({ kind: 'note', summary: '' }),
      '',
    ].join('\n'), 'utf8')
    const { events } = await readTimeline({ path: file })
    assert.equal(events.length, 1)
    assert.equal(events[0].summary, '好行')
    assert.equal(events[0].seq, 1)
  })

  test('concurrent appends produce distinct monotonic seqs without losing events', async () => {
    const file = path.join(await tmpDir('pdsh-tl-'), 'tl.jsonl')
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => appendEvent({ kind: 'note', summary: `c-${i}` }, { path: file })))
    assert.deepEqual(results.map((e) => e.seq).sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 1))
    assert.equal((await readTimeline({ path: file })).total, 12)
  })

  test('timelineDigest summarizes counts by kind/day and keeps highlights', async () => {
    const file = path.join(await tmpDir('pdsh-tl-'), 'tl.jsonl')
    await appendEvent({ kind: 'file-edit', summary: '改代码', at: '2026-12-24T01:00:00.000Z' }, { path: file })
    await appendEvent({ kind: 'error', summary: '测试挂了', at: '2026-12-24T02:00:00.000Z', task: 'task-013' }, { path: file })
    await appendEvent({ kind: 'decision', summary: '选了方案 A', at: '2026-12-25T02:00:00.000Z', task: 'task-013' }, { path: file })
    const digest = await timelineDigest({ path: file })
    assert.equal(digest.total, 3)
    assert.deepEqual(digest.byKind, { 'file-edit': 1, error: 1, decision: 1 })
    assert.equal(digest.byDay['2026-12-24'], 2)
    assert.deepEqual(digest.tasks, ['task-013'])
    assert.equal(digest.highlights.length, 2)
    assert.match(digest.text, /共 3 条事件/)
    assert.match(digest.text, /测试挂了/)
    const oneDay = await timelineDigest({ path: file, day: '2026-12-24' })
    assert.equal(oneDay.total, 2)
    assert.deepEqual(oneDay.range, { day: '2026-12-24' })
    assert.deepEqual(lastDaysRange(3, () => '2026-12-24T00:00:00.000Z'), { from: '2026-12-22', to: '2026-12-24' })
  })

  test('defaults to project .pdsh/timeline.jsonl and global scope to DSH_HOME/powerdsh', async () => {
    await appendEvent({ kind: 'task-done', summary: '任务收尾', task: 'task-013' }, { root })
    await appendEvent({ kind: 'note', summary: '全局一条' }, { root: '~global' })
    assert.equal(timelinePath(root), path.join(root, '.pdsh', 'timeline.jsonl'))
    assert.equal(timelinePath('~global'), path.join(home, 'powerdsh', 'timeline.jsonl'))
    const raw = JSON.parse(await fs.readFile(timelinePath(root), 'utf8').then((s) => s.trim().split('\n').at(-1)))
    assert.equal(raw.summary, '任务收尾')
    assert.equal((await readTimeline({ root: '~global' })).events.at(-1).summary, '全局一条')
  })
})
