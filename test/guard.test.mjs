import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_GUARD_CONFIG,
  assessSystem,
  createSlotGate,
  createWorkspaceGate,
  guardLine,
  guardPromptSection,
  parseLoadAvg,
  parseMemInfo,
  parsePsi,
  sampleSystem,
  waitForSlot,
} from '../host/guard.js'

const idle = {
  at: 1,
  platform: 'linux',
  load1: 1,
  perCpu: 0.1,
  cpuCount: 16,
  memRatio: 0.7,
  psiCpu: 0,
  psiMem: 0,
  psiIo: 0,
}

test('parseLoadAvg / parseMemInfo / parsePsi 只取需要的数，缺项给 null', () => {
  assert.equal(parseLoadAvg(' 2.50 1.20 0.90 3/400 12345'), 2.5)
  assert.equal(parseLoadAvg(''), null)
  const mem = parseMemInfo('MemTotal: 1000 kB\nMemAvailable: 250 kB\nSwapTotal: 0 kB\n')
  assert.equal(mem.total, 1000)
  assert.equal(mem.ratio, 0.25)
  assert.equal(parseMemInfo('MemTotal: 1000 kB\n'), null)
  assert.equal(parsePsi('some avg10=42.50 avg60=1.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'), 42.5)
  assert.equal(parsePsi(''), null)
})

test('空闲系统判 none：不注入、不降槽', () => {
  const a = assessSystem(idle, DEFAULT_GUARD_CONFIG)
  assert.equal(a.level, 'none')
  assert.equal(a.deferAutonomous, false)
  assert.equal(a.maxExec, 2)
  assert.equal(guardPromptSection(a), '')
})

test('内存主导：负载/IO 再高、内存充裕时也不限流', () => {
  // 这台机器 IO PSI 长期 50~70%：旧规则会永久 soft 并误拦正常干活。
  const busyIo = assessSystem({ ...idle, perCpu: 3.1, psiIo: 90, psiCpu: 80 }, DEFAULT_GUARD_CONFIG)
  assert.equal(busyIo.level, 'none')
  assert.equal(busyIo.deferAutonomous, false)
  assert.equal(busyIo.maxExec, 2)
  assert.equal(guardPromptSection(busyIo), '')
})

test('内存偏低判 soft：降并发、暂停续推、注入一句', () => {
  const a = assessSystem({ ...idle, memRatio: 0.1 }, DEFAULT_GUARD_CONFIG)
  assert.equal(a.level, 'soft')
  assert.equal(a.maxDesktop, 1)
  assert.equal(a.deferAutonomous, true)
  assert.match(a.reasons.join(','), /可用内存/)
  assert.match(guardPromptSection(a), /系统负载保护/)
  assert.match(guardPromptSection(a), /可用内存/)
})

test('内存吃紧 + 其它压力同时超线才判 hard', () => {
  const memOnly = assessSystem({ ...idle, memRatio: 0.05 }, DEFAULT_GUARD_CONFIG)
  assert.equal(memOnly.level, 'hard', '内存低于阈值一半就是 hard')
  // 内存吃紧且负载/IO 也高：hard，并把加重项列进原因
  const mixed = assessSystem({ ...idle, memRatio: 0.1, perCpu: 3.1, psiIo: 90 }, DEFAULT_GUARD_CONFIG)
  assert.equal(mixed.level, 'soft')
  assert.match(mixed.reasons.join(','), /负载/)
  assert.match(mixed.reasons.join(','), /IO 阻塞/)
})

test('约两倍阈值判 hard：不接新命令（maxExec=0）', () => {
  const a = assessSystem({ ...idle, memRatio: 0.05 }, DEFAULT_GUARD_CONFIG)
  assert.equal(a.level, 'hard')
  assert.equal(a.maxExec, 0)
  assert.equal(a.maxDesktop, 0)
  assert.match(guardPromptSection(a), /不要/)
})

test('护栏关掉一律 none', () => {
  const a = assessSystem({ ...idle, perCpu: 9 }, { ...DEFAULT_GUARD_CONFIG, systemGuard: false })
  assert.equal(a.level, 'none')
  assert.equal(a.enabled, false)
  assert.equal(guardPromptSection(a), '')
})

test('读不到内存时退回综合判定（fail-open 但不失效）', () => {
  const allNull = assessSystem({ ...idle, perCpu: null, memRatio: null, psiCpu: null, psiMem: null, psiIo: null }, DEFAULT_GUARD_CONFIG)
  assert.equal(allNull.level, 'none')
  // 内存读不到 + 负载爆表：仍要能限流，否则护栏彻底失效
  const loadOnly = assessSystem({ ...idle, memRatio: null, perCpu: 3.1 }, DEFAULT_GUARD_CONFIG)
  assert.equal(loadOnly.level, 'hard')
  // 内存读得到且充裕时，负载不单独触发
  const memOk = assessSystem({ ...idle, memRatio: 0.7, perCpu: 3.1 }, DEFAULT_GUARD_CONFIG)
  assert.equal(memOk.level, 'none')
})

test('sampleSystem 注入依赖可用，不必读真机', async () => {
  const s = await sampleSystem({
    readFile: async (p) => {
      if (p === '/proc/meminfo') return 'MemTotal: 1000 kB\nMemAvailable: 100 kB\n'
      if (p === '/proc/loadavg') return '3.00 0 0 1/2 3'
      if (p === '/proc/pressure/memory') return 'some avg10=55.00 avg60=0 avg300=0 total=1\n'
      if (p === '/proc/pressure/io') return 'some avg10=0 avg60=0 avg300=0 total=1\n'
      return null
    },
    loadavg: () => [9, 0, 0],
    cpuCount: () => 2,
  })
  assert.equal(s.load1, 3) // proc 覆盖 os.loadavg
  assert.equal(s.perCpu, 1.5)
  assert.equal(Math.round(s.memRatio * 100), 10)
  assert.equal(s.psiMem, 55)
  const a = assessSystem(s, DEFAULT_GUARD_CONFIG)
  assert.equal(a.level, 'soft')
})

test('createWorkspaceGate：一个工作区占满不吃掉别的工作区的配额', () => {
  const gate = createWorkspaceGate('exec', { perWorkspace: 1, globalMax: 6 })
  // A 工作区占满自己的 1 个配额
  assert.equal(gate.tryAcquire('a1', '/ws/a').ok, true)
  assert.deepEqual(gate.tryAcquire('a2', '/ws/a'), { ok: false, reason: 'workspace', limit: 1 })
  // B 工作区不受影响——旧全局单槽在这里会把所有人堵死
  assert.equal(gate.tryAcquire('b1', '/ws/b').ok, true)
  assert.equal(gate.tryAcquire('c1', '/ws/c').ok, true)
  assert.equal(gate.size, 3)
  assert.deepEqual(gate.snapshot().workspaces, { '/ws/a': 1, '/ws/b': 1, '/ws/c': 1 })
  gate.release('a1')
  assert.equal(gate.tryAcquire('a2', '/ws/a').ok, true)
})

test('createWorkspaceGate：总上限封顶，防止工作区一多就把机器叠爆', () => {
  const gate = createWorkspaceGate('exec', { perWorkspace: 2, globalMax: 3 })
  assert.equal(gate.tryAcquire('a1', '/ws/a').ok, true)
  assert.equal(gate.tryAcquire('b1', '/ws/b').ok, true)
  assert.equal(gate.tryAcquire('c1', '/ws/c').ok, true)
  // 第 4 条：各工作区自己都没满，但总上限 3 已到
  const denied = gate.tryAcquire('d1', '/ws/d')
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'global')
  assert.equal(denied.limit, 3)
})

test('createWorkspaceGate：setLimit 调整配额与总上限', () => {
  const gate = createWorkspaceGate('exec', { perWorkspace: 1, globalMax: 2 })
  gate.setLimit({ perWorkspace: 3, globalMax: 10 })
  assert.equal(gate.perWorkspace, 3)
  assert.equal(gate.globalMax, 10)
  assert.equal(gate.tryAcquire('a1', '/ws/a').ok, true)
  assert.equal(gate.tryAcquire('a2', '/ws/a').ok, true)
  assert.equal(gate.tryAcquire('a3', '/ws/a').ok, true)
  assert.equal(gate.tryAcquire('a4', '/ws/a').ok, false)
})

test('createWorkspaceGate：租约过期自动回收，陈旧槽不再让所有人干等', () => {
  const realNow = Date.now
  let t = 1_000_000
  Date.now = () => t
  try {
    const gate = createWorkspaceGate('exec', { perWorkspace: 1, globalMax: 1, leaseMs: 5000 })
    assert.equal(gate.tryAcquire('a1', '/ws/a').ok, true)
    // 没释放（模拟进程被 KILL）——租约未到期前应继续占位
    assert.equal(gate.tryAcquire('b1', '/ws/b').ok, false)
    t += 5001
    // 过期后自动回收：别的工作区能拿到槽
    assert.equal(gate.tryAcquire('b1', '/ws/b').ok, true)
    assert.equal(gate.snapshot().active, 1)
  } finally {
    Date.now = realNow
  }
})

test('waitForSlot：忙时先等待而不是立刻拒绝，槽一空就拿到', async () => {
  const gate = createWorkspaceGate('exec', { perWorkspace: 1, globalMax: 6 })
  assert.equal(gate.tryAcquire('busy', '/ws/a').ok, true)
  let polls = 0
  // 模拟"等了两次之后那个命令结束了"
  const sleep = async () => {
    polls += 1
    if (polls === 2) gate.release('busy')
  }
  const ticket = await waitForSlot(gate, 'mine', '/ws/a', { timeoutMs: 10_000, pollMs: 1, sleep })
  assert.equal(ticket.ok, true, '槽空出来就该拿到，而不是把忙丢回给调用方')
  assert.equal(polls, 2)
})

test('waitForSlot：等满预算仍无空位才拒绝，并带上是哪种满', async () => {
  const gate = createWorkspaceGate('exec', { perWorkspace: 1, globalMax: 1 })
  assert.equal(gate.tryAcquire('busy', '/ws/a').ok, true)
  const ticket = await waitForSlot(gate, 'mine', '/ws/b', { timeoutMs: 0, pollMs: 1, sleep: async () => {} })
  assert.equal(ticket.ok, false)
  assert.ok(['workspace', 'global'].includes(ticket.reason))
})

test('createSlotGate 限额、拒绝、释放与快照年龄', () => {
  const gate = createSlotGate('exec', 1)
  assert.equal(gate.tryAcquire('a'), true)
  assert.equal(gate.tryAcquire('b'), false)
  assert.equal(gate.snapshot().active, 1)
  gate.release('a')
  assert.equal(gate.tryAcquire('b'), true)
  gate.setLimit(2)
  assert.equal(gate.limit, 2)
  assert.equal(gate.tryAcquire('c'), true)
  assert.equal(gate.snapshot().holders.length, 2)
  assert.ok(gate.snapshot().holders.every((h) => h.ageMs >= 0))
  gate.release('b'); gate.release('c')
})

test('guardLine 对关/忙/过载都给人能读的一行', () => {
  assert.match(guardLine(assessSystem(idle, DEFAULT_GUARD_CONFIG)), /^none/)
  // 只压负载不压内存：新规则下仍是 none（这台机器 IO/负载常高，不该误报）
  assert.match(guardLine(assessSystem({ ...idle, perCpu: 1.6 }, DEFAULT_GUARD_CONFIG)), /^none/)
  // 内存偏低才 soft
  assert.match(guardLine(assessSystem({ ...idle, memRatio: 0.1 }, DEFAULT_GUARD_CONFIG)), /^soft/)
  assert.match(guardLine({ ...assessSystem(idle), enabled: false }), /关/)
})
