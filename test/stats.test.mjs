/**
 * 省调用账本：按天累计"插件自己花了几次模型调用"。
 *
 * 关键契约：计数器是进程内只涨的，所以必须记**差值**；重启后第一次记录不该把
 * 上一个进程的账重复抄一遍。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

import { dayKey, deltaOf, readStats, recordStats, statsPath, summarizeStats } from '../host/stats.js'
import { cleanupAll, isolateHome } from './helpers.mjs'

before(isolateHome)
after(cleanupAll)

const shape = (n) => ({
  reflect: { checked: n, unfulfilled: 0, forced: 0, deferred: 0, distilled: n, mechanical: n, skipped: 0, errors: 0 },
  compact: { runs: 0, preTurn: 0, preTurnCompacted: 0, distilled: 0, mechanical: n, skipped: 0, errors: 0 },
  auto: { scheduled: 0, queued: n, fired: n, skipped: 0, errors: 0 },
})

describe('deltaOf', () => {
  test('counts only what moved since the last snapshot', () => {
    const delta = deltaOf(shape(3), shape(1))
    assert.equal(delta.reflect.distilled, 2)
    assert.equal(delta.compact.mechanical, 2)
    assert.equal(delta.auto.fired, 2)
  })

  test('a counter that went backwards never goes negative', () => {
    // 计数器只涨；真变小了（例如换了进程）就当这一轮没动，绝不记成负数。
    assert.equal(deltaOf(shape(1), shape(5)), null)
    const mixed = deltaOf({ ...shape(1), auto: { ...shape(1).auto, fired: 7 } }, { ...shape(5), auto: { ...shape(5).auto, fired: 2 } })
    assert.equal(mixed.auto.fired, 5, '涨的照记')
    assert.equal(mixed.reflect.distilled, 0, '跌的不记，也不为负')
  })

  test('a quiet turn writes nothing', () => {
    assert.equal(deltaOf(shape(2), shape(2)), null, '没动过就不落盘')
    assert.equal(deltaOf(shape(0), null), null, '全是 0 也等于没动')
    assert.equal(deltaOf(shape(1), null).reflect.distilled, 1, '重启后第一次记录从 0 起算')
  })
})

describe('recordStats / summarizeStats', () => {
  test('a delta lands in today bucket and survives a re-read', async () => {
    const before = await readStats()
    const bucket = await recordStats(shape(2), shape(0))
    assert.equal(bucket.reflect.mechanical, 2)
    const store = await readStats()
    assert.equal(store.days[dayKey()].reflect.mechanical, 2)
    assert.equal(Object.keys(before.days).length, 0, '一开始没有账')
    const file = statsPath()
    assert.match(file, /stats\.json$/)
    await fs.access(file)
  })

  test('two increments in one day add up (not overwrite)', async () => {
    const base = ((await readStats()).days[dayKey()]?.reflect?.mechanical) ?? 0
    await recordStats(shape(1), shape(0))
    const second = await recordStats(shape(2), shape(1))
    assert.equal(second.reflect.mechanical, base + 2, '同一天两次各 +1，累计而不是覆盖')
  })

  test('the summary answers "今天省了几次模型调用" and the two ratios', async () => {
    const store = {
      version: 1,
      days: {
        [dayKey()]: {
          reflect: { distilled: 4, mechanical: 3 },
          compact: { mechanical: 1 },
          auto: { queued: 4, fired: 2 },
        },
      },
    }
    const summary = summarizeStats(store)
    assert.equal(summary.window.week.reflect.mechanical, 3)
    assert.equal(summary.derived.modelCallsSaved, 4, '反思 3 + 压缩 1')
    assert.equal(summary.derived.mechanicalShare, 0.75, '3 机械 / 4 蒸出')
    assert.equal(summary.derived.deliveryRate, 0.5, '2 投递 / 4 排队')
    assert.equal(summary.days.length, 1)
    assert.equal(summary.derived.delivered, 2)
  })

  test('no data yet gives null ratios instead of fake zeros', () => {
    const summary = summarizeStats({ version: 1, days: {} })
    assert.equal(summary.derived.mechanicalShare, null)
    assert.equal(summary.derived.deliveryRate, null)
    assert.equal(summary.derived.modelCallsSaved, 0)
  })
})
