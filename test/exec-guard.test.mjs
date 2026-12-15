import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_EXEC_GUARD_CONFIG,
  commandDigest,
  commandKey,
  createExecGuard,
  formatBlocked,
} from '../host/exec-guard.js'

const args = (over = {}) => ({ key: 's1', shell: 'bash', code: 'echo hi', cwd: '/p', ...over })

test('命令指纹只认 shell+code+cwd，参数/目录不同就是不同命令', () => {
  assert.equal(commandKey(args()), commandKey(args()))
  assert.notEqual(commandKey(args()), commandKey(args({ shell: 'sh' })))
  assert.notEqual(commandKey(args()), commandKey(args({ code: 'echo bye' })))
  assert.notEqual(commandKey(args()), commandKey(args({ cwd: '/q' })))
})

test('摘要取首个非空行，超长截断并带省略号', () => {
  assert.equal(commandDigest('  echo hi  \n  ls  '), 'echo hi | ls')
  assert.equal(commandDigest('x'.repeat(100), 10), 'xxxxxxxxxx…')
  assert.equal(commandDigest(''), '(空)')
})

test('同一命令到阈值就拒绝，换命令仍放行', () => {
  let t = 1000
  const guard = createExecGuard({ execRepeatMax: 2 }, { now: () => t })
  assert.equal(guard.check(args()).blocked, false)
  assert.equal(guard.check(args()).blocked, false)
  const third = guard.check(args())
  assert.equal(third.blocked, true)
  assert.equal(third.kind, 'repeat')
  assert.match(third.reason, /已执行 2 次（上限 2）/)
  assert.match(third.hint, /不要继续|改成不同/)
  assert.equal(guard.check(args({ code: 'echo other' })).blocked, false)
})

test('重复窗口过期后计数清零，不再拒绝', () => {
  let t = 1000
  const guard = createExecGuard({ execRepeatMax: 1, execRepeatWindowMs: 1000 }, { now: () => t })
  assert.equal(guard.check(args()).blocked, false)
  assert.equal(guard.check(args()).blocked, true)
  t += 1001
  assert.equal(guard.check(args()).blocked, false)
})

test('连续失败到阈值就跳出，成功清零重来', () => {
  const guard = createExecGuard({ execFailStreakMax: 2 })
  guard.check(args())
  guard.record({ ...args(), result: { timedOut: true } })
  assert.equal(guard.check(args({ code: 'b' })).blocked, false)
  guard.record({ ...args({ code: 'b' }), result: { code: 1 } })
  const blocked = guard.check(args({ code: 'c' }))
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.kind, 'fail-streak')
  assert.match(blocked.reason, /连续 2 条命令失败或超时/)
  // 成功清零：后续命令恢复放行
  guard.reset('s1')
  guard.check(args())
  guard.record({ ...args(), result: { code: 0 } })
  guard.check(args({ code: 'd' }))
  guard.record({ ...args({ code: 'd' }), result: { code: 0 } })
  assert.equal(guard.check(args({ code: 'e' })).blocked, false)
})

test('会话 key 隔离：一个会话连败不影响另一个', () => {
  const guard = createExecGuard({ execFailStreakMax: 1 })
  guard.check(args())
  guard.record({ ...args(), result: { error: 'boom' } })
  assert.equal(guard.check(args({ key: 's2' })).blocked, false)
})

test('error / 非零 code / 超时都算失败；code=0 与 null 不算失败', () => {
  for (const result of [{ timedOut: true }, { error: 'x' }, { code: 2 }]) {
    const guard = createExecGuard({ execFailStreakMax: 1 })
    guard.check(args())
    guard.record({ ...args(), result })
    assert.equal(guard.check(args({ code: 'b' })).blocked, true, JSON.stringify(result))
  }
  for (const result of [{ code: 0 }, { code: null }]) {
    const guard = createExecGuard({ execFailStreakMax: 1 })
    guard.check(args())
    guard.record({ ...args(), result })
    assert.equal(guard.check(args({ code: 'b' })).blocked, false, JSON.stringify(result))
  }
})

test('关掉开关后什么都不拦', () => {
  const guard = createExecGuard({ execLoopGuard: false, execRepeatMax: 1, execFailStreakMax: 1 })
  for (let i = 0; i < 5; i += 1) {
    assert.equal(guard.check(args()).blocked, false)
    guard.record({ ...args(), result: { error: 'x' } })
  }
})

test('configure 动态改阈值与开关', () => {
  const guard = createExecGuard()
  guard.configure({ execLoopGuard: false })
  assert.equal(guard.check(args()).blocked, false)
  guard.configure({ execLoopGuard: true, execRepeatMax: 1 })
  assert.equal(guard.check(args()).blocked, false)
  assert.equal(guard.check(args()).blocked, true)
})

test('formatBlocked 输出拒绝原因、命令摘要与跳出提示', () => {
  const guard = createExecGuard({ execRepeatMax: 1 })
  guard.check(args({ code: 'npm test' }))
  const blocked = guard.check(args({ code: 'npm test' }))
  const text = formatBlocked(blocked, '系统忙')
  assert.match(text, /拒绝执行/)
  assert.match(text, /命令：npm test/)
  assert.match(text, /改成不同/)
  assert.match(text, /系统忙/)
  assert.equal(formatBlocked({ blocked: false }), '')
})

test('默认值与 snapshot', () => {
  const guard = createExecGuard()
  assert.equal(guard.limit.repeatMax, DEFAULT_EXEC_GUARD_CONFIG.execRepeatMax)
  const snap = guard.snapshot('s1')
  assert.equal(snap.enabled, true)
  assert.equal(snap.streak, 0)
  assert.equal(typeof snap.repeatMax, 'number')
})
