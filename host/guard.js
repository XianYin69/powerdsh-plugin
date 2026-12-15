/**
 * 系统负载护栏（防 DSH 把机器拖到假死/卡顿）。全部本地、离线、零模型调用。
 *
 * 动机不是"保险起见加个开关"，而是这个插件自己就有几条能把机器吃满的路径：
 *   - 自动续推 + 反思蒸馏 + 质量命令，每轮结束都在后台排队叠加；
 *   - pdsh_run / 截图 / Python 桌面驱动可以并发堆起来，每个都起进程；
 *   - 老版 pdsh_run 超时后只 kill 直接子进程并等 close，孙进程装死就永久挂。
 *
 * 这里只做两件便宜的事：
 *   1. 采样（loadavg / 内存 / PSI），把"机器现在忙不忙"判成 none/soft/hard；
 *   2. 给昂贵的工具调用发准入证（槽位），忙时拒绝新调用、宁可让模型等一轮。
 *
 * 任何读不到 / 判不准的情况一律 fail-open（按空闲处理）：护栏不能把功能弄没。
 */
import fs from 'node:fs/promises'
import os from 'node:os'

export const DEFAULT_GUARD_CONFIG = Object.freeze({
  systemGuard: true,
  systemGuardLoadPerCpu: 1.5,
  systemGuardMemFreeRatio: 0.12,
  systemGuardPsiAvg10: 40,
  systemGuardMaxExec: 2,
  systemGuardMaxDesktop: 1,
  systemGuardSampleTtlMs: 3000,
})

const num = (value, fallback = null) => {
  // null/'' 会变成 0（Number(null) === 0），那正是"读不到"的形状，必须先挡掉：
  // 否则内存读不到时 memRatio=0 被当成"内存耗尽"，护栏会永远误报过载。
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** `/proc/loadavg` 的第一个数（1 分钟负载）。 */
export function parseLoadAvg(text) {
  const first = String(text ?? '').trim().split(/\s+/)[0]
  return num(first)
}

/** `/proc/meminfo` → 可用内存占比。老内核没有 MemAvailable 就返回 null。 */
export function parseMemInfo(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const pick = (key) => {
    const line = lines.find((row) => row.startsWith(key + ':'))
    return line ? num(line.slice(key.length + 1).trim().split(/\s+/)[0]) : null
  }
  const total = pick('MemTotal')
  const available = pick('MemAvailable')
  if (!total || available === null || available > total) return null
  return { total, available, ratio: available / total }
}

/** `/proc/pressure/<resource>` 的 `some avg10=`（0–100）。 */
export function parsePsi(text) {
  const line = String(text ?? '').split(/\r?\n/).find((row) => row.trim().startsWith('some '))
  if (!line) return null
  const found = line.match(/avg10=([\d.]+)/)
  return found ? num(found[1]) : null
}

/**
 * 取一次系统快照。Linux 走 /proc，其他平台只拿 os.loadavg()；失败项留 null。
 * 依赖全部可注入，测试不用碰真机。
 */
export async function sampleSystem({
  readFile = (p) => fs.readFile(p, 'utf8'),
  loadavg = () => os.loadavg(),
  cpuCount = () => os.cpus().length,
  now = () => Date.now(),
} = {}) {
  const sample = {
    at: now(),
    platform: process.platform,
    load1: null,
    perCpu: null,
    cpuCount: num(cpuCount?.(), 0) || 0,
    memRatio: null,
    psiCpu: null,
    psiMem: null,
    psiIo: null,
  }
  try {
    sample.load1 = num(loadavg?.()[0])
  } catch { /* fail-open */ }
  if (sample.load1 !== null && sample.cpuCount > 0) sample.perCpu = sample.load1 / sample.cpuCount
  if (process.platform === 'linux') {
    const read = async (p) => {
      try {
        return await readFile(p)
      } catch {
        return null
      }
    }
    const [mem, cpu, memPsi, io] = await Promise.all([
      read('/proc/meminfo'),
      read('/proc/loadavg'),
      read('/proc/pressure/memory'),
      read('/proc/pressure/io'),
    ])
    // /proc/loadavg 比 os.loadavg() 更贴近容器内的真实值（两者都留着，取得到就用 proc）。
    const procLoad = parseLoadAvg(cpu)
    if (procLoad !== null) {
      sample.load1 = procLoad
      if (sample.cpuCount > 0) sample.perCpu = procLoad / sample.cpuCount
    }
    const memInfo = parseMemInfo(mem)
    if (memInfo) sample.memRatio = memInfo.ratio
    sample.psiMem = parsePsi(memPsi)
    sample.psiIo = parsePsi(io)
  }
  return sample
}

/**
 * 快照 → 背压判定。纯函数，规则写死在这儿，便于审计与测试。
 * hard 只由"明显过载"触发：负载 ≥ 2×阈值 / 可用内存 < 阈值一半 / PSI ≥ 2×阈值。
 * 轻微超线是 soft：还能干活，但不该再叠加后台任务与并发子进程。
 */
export function assessSystem(sample, config = {}) {
  const cfg = { ...DEFAULT_GUARD_CONFIG, ...(config ?? {}) }
  const reasons = []
  let hard = false
  let soft = false
  const loadLine = Math.max(0.1, num(cfg.systemGuardLoadPerCpu, 1.5))
  const perCpu = num(sample?.perCpu)
  if (perCpu !== null) {
    if (perCpu >= loadLine * 2) {
      hard = true
      reasons.push(`负载 ${perCpu.toFixed(1)}/核`)
    } else if (perCpu >= loadLine) {
      soft = true
      reasons.push(`负载 ${perCpu.toFixed(1)}/核`)
    }
  }
  const memLine = Math.max(0.02, Math.min(0.5, num(cfg.systemGuardMemFreeRatio, 0.12)))
  const memRatio = num(sample?.memRatio)
  if (memRatio !== null) {
    if (memRatio <= memLine / 2) {
      hard = true
      reasons.push(`可用内存 ${(memRatio * 100).toFixed(1)}%`)
    } else if (memRatio <= memLine) {
      soft = true
      reasons.push(`可用内存 ${(memRatio * 100).toFixed(1)}%`)
    }
  }
  const psiLine = Math.max(1, num(cfg.systemGuardPsiAvg10, 40))
  for (const [key, label] of [['psiCpu', 'CPU 阻塞'], ['psiMem', '内存阻塞'], ['psiIo', 'IO 阻塞']]) {
    const value = num(sample?.[key])
    if (value === null) continue
    if (value >= psiLine * 2) {
      hard = true
      reasons.push(`${label} ${value.toFixed(0)}%`)
    } else if (value >= psiLine) {
      soft = true
      reasons.push(`${label} ${value.toFixed(0)}%`)
    }
  }
  const enabled = cfg.systemGuard !== false
  const level = !enabled ? 'none' : hard ? 'hard' : soft ? 'soft' : 'none'
  return {
    level,
    enabled,
    reasons: level === 'none' ? [] : reasons,
    // 忙时只留一个重活槽；hard 直接不接新活。
    maxExec: level === 'hard' ? 0 : level === 'soft' ? 1 : Math.max(1, Math.floor(num(cfg.systemGuardMaxExec, 2))),
    maxDesktop: level === 'hard' ? 0 : level === 'soft' ? 1 : Math.max(1, Math.floor(num(cfg.systemGuardMaxDesktop, 1))),
    deferAutonomous: level !== 'none',
    sample,
  }
}

/** 注入提示：只在忙的时候说一句，空闲时一个 token 都不花。 */
export function guardPromptSection(assessment) {
  if (!assessment || assessment.level === 'none') return ''
  if (assessment.level === 'hard') {
    return [
      '## 系统负载保护',
      `当前机器过载（${assessment.reasons.join('、') || '系统繁忙'}）。**不要**发起新的长命令、批量测试、截图或子智能体；先停下等负载回落，或只做本地只读的小步骤。`,
    ].join('\n')
  }
  return [
    '## 系统负载保护',
    `当前机器偏忙（${assessment.reasons.join('、') || '系统繁忙'}）。一次只做一件事：不要并发多条 pdsh_run、不要连续截图、不要跑整仓测试；必须跑长命令时先用 pdsh_run 单条串行。`,
  ].join('\n')
}

/** 面向人/面板的一行投影。 */
export function guardLine(assessment) {
  if (!assessment) return '—'
  if (!assessment.enabled) return '护栏关'
  const s = assessment.sample ?? {}
  const load = s.perCpu === null || s.perCpu === undefined ? '?' : s.perCpu.toFixed(2)
  const mem = s.memRatio === null || s.memRatio === undefined ? '?' : (s.memRatio * 100).toFixed(0) + '%'
  const tail = assessment.reasons.length ? ` · ${assessment.reasons.join('、')}` : ''
  return `${assessment.level} · 负载 ${load}/核 · 可用内存 ${mem}${tail}`
}

/**
 * 并发槽。调用方必须 try/finally release，否则一次异常会永久占槽——
 * 这正是要防的那类"假死"，所以 acquire 记录时间戳，snapshot 里能看见 leak。
 */
export function createSlotGate(name, defaultMax) {
  const active = new Map()
  let max = Math.max(1, Math.floor(num(defaultMax, 1)))
  return {
    name,
    setLimit(value) {
      const next = Math.floor(num(value, max))
      if (next >= 1) max = next
      return max
    },
    get limit() {
      return max
    },
    get size() {
      return active.size
    },
    tryAcquire(key) {
      if (active.size >= max) return false
      active.set(String(key), Date.now())
      return true
    },
    release(key) {
      active.delete(String(key))
    },
    snapshot() {
      const now = Date.now()
      return {
        name,
        active: active.size,
        limit: max,
        holders: [...active.entries()].map(([key, at]) => ({ key, ageMs: now - at })),
      }
    },
  }
}
