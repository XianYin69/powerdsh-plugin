/**
 * 能力升级路由：连败 ≥N 触发升级、成功回落、未配路由只记账、验收不过算连败。
 * 纯逻辑，不碰真实模型。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createUpgradeRouter, upgradeKeyOf } from '../host/upgrader.js'

test('连败达阈值触发升级，成功一次回落', () => {
  const router = createUpgradeRouter({ upgradeFailStreakMax: 2, upgradeProvider: 'deepseek', upgradeModel: 'reasoner-x' })
  router.recordFailure('distill')
  assert.equal(router.routeOf('distill').upgraded, false)
  router.recordFailure('distill', { reason: 'no usable nodes' })
  const route = router.routeOf('distill')
  assert.equal(route.upgraded, true)
  assert.equal(route.provider, 'deepseek')
  assert.equal(route.model, 'reasoner-x')
  assert.match(route.reason, /自动升级/)
  router.recordSuccess('distill')
  assert.equal(router.routeOf('distill').upgraded, false)
  assert.equal(router.routeOf('distill').streak, 0)
})

test('未配升级路由：只记账不路由（行为同旧版）', () => {
  const router = createUpgradeRouter({ upgradeFailStreakMax: 1 })
  router.recordFailure('run:abc')
  const route = router.routeOf('run:abc')
  assert.equal(route.upgraded, false)
  assert.equal(route.provider, null)
  assert.equal(route.streak, 1)
})

test('配置了 provider 缺 model：不升级', () => {
  const router = createUpgradeRouter({ upgradeFailStreakMax: 1, upgradeProvider: 'deepseek', upgradeModel: '' })
  router.recordFailure('compaction')
  assert.equal(router.routeOf('compaction').upgraded, false)
})

test('目标互相隔离：一个目标的连败不升级另一个', () => {
  const router = createUpgradeRouter({ upgradeFailStreakMax: 1, upgradeProvider: 'p', upgradeModel: 'm' })
  router.recordFailure('distill')
  assert.equal(router.routeOf('distill').upgraded, true)
  assert.equal(router.routeOf('consolidate').upgraded, false)
})

test('升级动作只记一次：连败期间 upgradedCount 不重复递增', () => {
  let at = 1000
  const router = createUpgradeRouter({ upgradeFailStreakMax: 2, upgradeProvider: 'p', upgradeModel: 'm' }, { now: () => at })
  router.recordFailure('distill')
  router.recordFailure('distill')
  const first = router.snapshot().targets.find((t) => t.key === 'distill')
  router.recordFailure('distill')
  router.recordFailure('distill')
  const again = router.snapshot().targets.find((t) => t.key === 'distill')
  assert.equal(first.upgradedCount, 1)
  assert.equal(again.upgradedCount, 1)
  assert.equal(again.streak, 4)
})

test('configure 运行期改路由：改后连败按新阈值触发', () => {
  const router = createUpgradeRouter({ upgradeFailStreakMax: 5 })
  router.recordFailure('distill')
  router.configure({ upgradeFailStreakMax: 1, upgradeProvider: 'p', upgradeModel: 'm' })
  assert.equal(router.routeOf('distill').upgraded, true)
})

test('upgradeKeyOf 拼接并过滤空段', () => {
  assert.equal(upgradeKeyOf('run', '', 'sid-1'), 'run:sid-1')
  assert.equal(upgradeKeyOf('distill'), 'distill')
})
