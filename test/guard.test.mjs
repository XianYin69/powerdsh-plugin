import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_GUARD_CONFIG,
  assessSystem,
  createSlotGate,
  guardLine,
  guardPromptSection,
  parseLoadAvg,
  parseMemInfo,
  parsePsi,
  sampleSystem,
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

test('轻微超线判 soft：降并发、暂停续推、注入一句', () => {
  const a = assessSystem({ ...idle, perCpu: 1.6, memRatio: 0.1 }, DEFAULT_GUARD_CONFIG)
  assert.equal(a.level, 'soft')
  assert.equal(a.maxExec, 1)
  assert.equal(a.maxDesktop, 1)
  assert.equal(a.deferAutonomous, true)
  assert.match(a.reasons.join(','), /负载/)
  assert.match(a.reasons.join(','), /可用内存/)
  assert.match(guardPromptSection(a), /系统负载保护/)
})

test('约两倍阈值判 hard：不接新命令（maxExec=0）', () => {
  const a = assessSystem({ ...idle, perCpu: 3.1, psiIo: 90 }, DEFAULT_GUARD_CONFIG)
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

test('读不到指标的项作废，剩余项照判（fail-open）', () => {
  const a = assessSystem({ ...idle, perCpu: null, memRatio: null, psiCpu: null, psiMem: null, psiIo: null }, DEFAULT_GUARD_CONFIG)
  assert.equal(a.level, 'none')
  const b = assessSystem({ ...idle, perCpu: null, memRatio: 0.05 }, DEFAULT_GUARD_CONFIG)
  assert.equal(b.level, 'hard')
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
  assert.match(guardLine(assessSystem({ ...idle, perCpu: 1.6 }, DEFAULT_GUARD_CONFIG)), /soft/)
  assert.match(guardLine({ ...assessSystem(idle), enabled: false }), /关/)
})
