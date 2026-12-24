/**
 * 失败 → runbook（host/runbook.js）：指纹归并、阈值沉淀、复用与回补。
 *
 * 测的是契约：
 *   1) 同类报错（不同数字/哈希/路径）归到同一指纹，不同报错分开；
 *   2) 写盘前脱敏，磁盘不落密钥与家目录明文；
 *   3) 满阈值才生成草稿，重复调用不造重复手册，命中数递增；
 *   4) 人工补步骤 → verified 后复用命中；retired 不再命中；
 *   5) ingestTimelineFailures 游标幂等；render/digest 纯函数。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  DEFAULT_MIN_HITS,
  RUNBOOK_STATUSES,
  captureFailure,
  deleteRunbook,
  draftRunbook,
  failuresFromTimeline,
  findRunbook,
  globalRunbookPath,
  ingestTimelineFailures,
  listRunbooks,
  normalizeErrorText,
  readRunbook,
  readRunbookLedger,
  renderRunbook,
  runbookDigest,
  runbookDir,
  runbookPath,
} from '../host/runbook.js'
import { appendEvent, readTimeline } from '../host/timeline.js'
import { cleanupAll, isolateHome, tmpDir } from './helpers.mjs'

let home
let root

before(async () => {
  home = await isolateHome()
  root = await tmpDir('pdsh-rb-root-')
})
after(cleanupAll)

describe('runbook: 指纹', () => {
  test('归一化抹掉数字、哈希与路径，同类报错聚到一起', () => {
    const a = normalizeErrorText('ECONNRESET at /tmp/abc123/socket.js:42 retry 3 (sha 9f8e7d6c5b4a3210)')
    const b = normalizeErrorText('ECONNRESET at /var/run/other/socket.js:99 retry 7 (sha 0123456789abcdef)')
    assert.equal(a, b)
    assert.match(a, /econnreset/)
  })

  test('不同报错指纹不同；空输入返回 null', async () => {
    const { failureFingerprint } = await import('../host/runbook.js')
    const a = failureFingerprint('ECONNRESET retry 3')
    const b = failureFingerprint('ENOENT no such file')
    assert.ok(a && b)
    assert.notEqual(a, b)
    assert.equal(failureFingerprint(''), null)
    assert.equal(failureFingerprint('   '), null)
    assert.equal(failureFingerprint({ kind: 'error', summary: '' }), null)
  })

  test('状态集合与默认阈值有界定', () => {
    assert.deepEqual([...RUNBOOK_STATUSES], ['draft', 'verified', 'retired'])
    assert.ok(DEFAULT_MIN_HITS >= 2)
  })
})

describe('runbook: 沉淀与复用', () => {
  const message = 'git push 失败：remote hang up after 12s at /tmp/x/y.log'

  test('未满阈值只记失败事件与计数，不建手册', async () => {
    const r = await tmpDir('pdsh-rb-once-')
    const first = await captureFailure(r, { summary: message, task: 'task-013' })
    assert.ok(first.fingerprint)
    assert.equal(first.hits, 1)
    assert.equal(first.runbook, null)
    assert.equal(first.created, false)
    assert.equal(first.event.kind, 'error')
    assert.equal(first.event.meta.fingerprint, first.fingerprint)

    const ledger = await readRunbookLedger(r)
    assert.equal(ledger.counts[first.fingerprint], 1)
    assert.equal((await listRunbooks(r)).length, 0)
    assert.equal(await findRunbook(r, message), null)
  })

  test('第二次同类失败生成草稿手册，第三次只更新计数', async () => {
    const r = await tmpDir('pdsh-rb-grow-')
    const a = await captureFailure(r, { summary: message, task: 'task-013' })
    const b = await captureFailure(r, { summary: 'git push 失败：remote hang up after 99s at /tmp/z/w.log', task: 'task-014' })
    assert.equal(a.fingerprint, b.fingerprint)
    assert.equal(b.hits, 2)
    assert.equal(b.graded, true)
    assert.equal(b.created, true)
    assert.equal(b.runbook.status, 'draft')
    assert.equal(b.runbook.hits, 2)
    assert.deepEqual(b.runbook.steps, [])

    const file = runbookPath(r, b.runbook.id)
    assert.equal(await fs.stat(file).then((s) => s.isFile()), true)
    const c = await captureFailure(r, { summary: message })
    assert.equal(c.hits, 3)
    assert.equal(c.created, false)
    assert.equal((await readRunbook(r, b.runbook.id)).hits, 3)
    assert.deepEqual((await listRunbooks(r)).map((x) => x.id), [b.runbook.id])
  })

  test('写盘前脱敏：家目录和密钥不落磁盘', async () => {
    const r = await tmpDir('pdsh-rb-secret-')
    const secret = `${home}/.dsh/keys/private.pem`
    await captureFailure(r, {
      summary: `加载失败 api_key=sk-abcdefghijklmnopqrstuvwxyz file=${secret}`,
      detail: `Bearer superSecretToken123456`,
    }, { minHits: 1, home })
    const text = await fs.readFile(path.join(r, '.pdsh', 'timeline.jsonl'), 'utf8')
    assert.ok(!text.includes(secret))
    assert.ok(!text.includes('sk-abcdefghijklmnopqrstuvwxyz'))
    assert.ok(!text.includes('superSecretToken123456'))
    assert.ok(text.includes('[REDACTED]'))
  })

  test('人工补步骤并 verified 后命中；retired 不再命中；delete 移除手册', async () => {
    const r = await tmpDir('pdsh-rb-verify-')
    await captureFailure(r, message)
    const second = await captureFailure(r, message)
    const id = second.runbook.id

    const { updateRunbook } = await import('../host/runbook.js')
    const verified = await updateRunbook(r, id, {
      status: 'verified',
      steps: ['检查远端 SSH 隧道', '重跑 git push'],
      note: '人工复核通过',
    })
    assert.equal(verified.status, 'verified')
    assert.deepEqual(verified.steps, ['检查远端 SSH 隧道', '重跑 git push'])
    assert.equal(verified.note, '人工复核通过')

    const hit = await findRunbook(r, message)
    assert.equal(hit?.id, id)
    assert.equal(hit?.status, 'verified')
    const rendered = renderRunbook(hit)
    assert.match(rendered, /检查远端 SSH 隧道/)
    assert.match(rendered, /人工复核通过/)

    assert.equal(await updateRunbook(r, id, { status: 'bogus' }), null)
    await updateRunbook(r, id, { status: 'retired' })
    assert.equal(await findRunbook(r, message), null)
    assert.deepEqual((await listRunbooks(r, { status: 'verified' })), [])

    assert.equal(await deleteRunbook(r, id), true)
    assert.equal(await readRunbook(r, id), null)
    assert.equal(await deleteRunbook(r, id), false)
    // 计数还在：下次同类失败仍能立刻重建
    assert.equal((await readRunbookLedger(r)).counts[second.fingerprint], 2)
  })

  test('路径与便捷函数形状', () => {
    assert.equal(path.basename(runbookDir(root)), 'runbooks')
    assert.ok(globalRunbookPath().endsWith(path.join('powerdsh', 'runbooks', 'ledger.json')))
    assert.equal(draftRunbook('abc123', { summary: '失败' }).status, 'draft')
  })
})

describe('runbook: 时间线回补', () => {
  test('failuresFromTimeline 只收 error 事件并带 seq', () => {
    const items = failuresFromTimeline([
      { kind: 'error', summary: 'E1 fail 1', seq: 1 },
      { kind: 'note', summary: 'ignore', seq: 2 },
      { kind: 'error', summary: 'E1 fail 2', seq: 3 },
    ])
    assert.equal(items.length, 2)
    assert.equal(items[0].seq, 1)
    assert.equal(items[0].fingerprint, items[1].fingerprint)
  })

  test('ingestTimelineFailures 按游标幂等，新事件继续累加', async () => {
    const r = await tmpDir('pdsh-rb-ingest-')
    await appendEvent({ kind: 'error', summary: 'build failed on line 12' }, { root: r })
    await appendEvent({ kind: 'error', summary: 'build failed on line 99' }, { root: r })
    await appendEvent({ kind: 'error', summary: 'other: ENOENT' }, { root: r })

    const first = await ingestTimelineFailures(r)
    assert.equal(first.failures, 3)
    assert.equal(first.created, 1)
    assert.equal(first.ingestedSeq, 3)
    assert.equal((await listRunbooks(r)).length, 1)

    const again = await ingestTimelineFailures(r)
    assert.equal(again.failures, 0)
    assert.equal(again.created, 0)
    const ledgerAfter = await readRunbookLedger(r)
    const buildFingerprint = Object.keys(ledgerAfter.counts).find((fp) => ledgerAfter.counts[fp] === 2)
    assert.ok(buildFingerprint, '同一指纹的两条事件应累计到 2')
    assert.deepEqual(Object.keys(ledgerAfter.counts).length, 2)

    await appendEvent({ kind: 'error', summary: 'build failed on line 7' }, { root: r })
    const third = await ingestTimelineFailures(r)
    assert.equal(third.failures, 1)
    assert.equal(third.ingestedSeq, 4)
    const books = await listRunbooks(r)
    assert.equal(books.length, 1)
    assert.equal(books[0].hits, 3)
  })

  test('captureFailure 写过的事件不会被回补重复计数', async () => {
    const r = await tmpDir('pdsh-rb-nodup-')
    const a = await captureFailure(r, 'timeout on port 8080')
    const b = await captureFailure(r, 'timeout on port 9090')
    assert.equal(a.fingerprint, b.fingerprint)
    const ingest = await ingestTimelineFailures(r)
    assert.equal(ingest.failures, 0)
    assert.equal((await readRunbookLedger(r)).counts[a.fingerprint], 2)
    assert.equal((await readTimeline({ root: r, kind: 'error' })).total, 2)
  })
})

describe('runbook: 摘要与渲染', () => {
  test('renderRunbook 草稿与空值', () => {
    const book = draftRunbook('deadbeef', { summary: '连接被重置' })
    assert.match(renderRunbook(book), /草稿，待人工补充处置步骤/)
    assert.match(renderRunbook(book), /deadbeef/)
    assert.equal(renderRunbook(null), '')
  })

  test('runbookDigest 统计与排行', () => {
    const digest = runbookDigest([
      { id: 'a', title: 'A', status: 'draft', hits: 5 },
      { id: 'b', title: 'B', status: 'verified', hits: 9 },
      { id: 'c', title: 'C', status: 'retired', hits: 1 },
    ])
    assert.equal(digest.total, 3)
    assert.equal(digest.draft, 1)
    assert.equal(digest.verified, 1)
    assert.equal(digest.retired, 1)
    assert.equal(digest.top[0].id, 'b')
    assert.equal(runbookDigest(null).total, 0)
  })
})
