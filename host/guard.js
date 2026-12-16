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
  // 每个工作区的并发配额（不是全局总量）：一个工作区占满不该饿死其它工作区。
  systemGuardMaxExec: 2,
  systemGuardMaxDesktop: 1,
  // 跨工作区的总并发封顶：工作区再多也不会把机器叠爆。
  systemGuardMaxExecGlobal: 6,
  systemGuardMaxDesktopGlobal: 3,
  // 拿不到槽时先等一会儿（而不是立刻把"忙"丢回给模型，那会打断正在推进的任务）。
  systemGuardWaitMs: 20_000,
  // 系统忙时续推的推迟重试间隔与总预算：忙只是"晚一会儿"，不是"不做了"。
  systemGuardDeferRetryMs: 30_000,
  systemGuardDeferMaxWaitMs: 600_000,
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
 * 取一次系统快照。Linux 走 /proc，其他平台用 os.loadavg() + os.freemem/os.totalmem；
 * /proc 读不到时也退回 os 口径——护栏不能在 Windows 上整体失效。失败项留 null。
 * 依赖全部可注入，测试不用碰真机；platform 同样注入，Windows 形状可在 Linux 上覆盖。
 */
export async function sampleSystem({
  readFile = (p) => fs.readFile(p, 'utf8'),
  loadavg = () => os.loadavg(),
  cpuCount = () => os.cpus().length,
  freemem = () => os.freemem(),
  totalmem = () => os.totalmem(),
  now = () => Date.now(),
  platform = process.platform,
} = {}) {
  const sample = {
    at: now(),
    platform,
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
  if (platform === 'linux') {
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
  // 非 Linux 或 /proc 读不到（容器/老内核）：退回 os.freemem/os.totalmem。
  // freemem 含缓存，口径比 MemAvailable 宽松——兜底只会少误报，不会错误限流。
  if (sample.memRatio === null) {
    try {
      const total = num(totalmem?.(), 0)
      const free = num(freemem?.(), 0)
      if (total > 0 && free >= 0 && free <= total) sample.memRatio = free / total
    } catch { /* fail-open */ }
  }
  return sample
}

/**
 * 快照 → 背压判定。纯函数，规则写死在这儿，便于审计与测试。
 *
 * **内存主导**：只有「可用内存」能单独把状态推到 soft/hard。负载与 PSI 是加重项——
 * 它们只在内存也已经吃紧时参与，不单独触发限流。
 *
 * 为什么改：这台机器的 IO PSI 长期在 50–70%（磁盘慢是常态，不代表该停手），
 * 旧规则让闸门永久停在 soft、maxExec=1，把正常干活也一起拦了——护栏误伤比不设护栏更糟。
 * CPU 被吃满但内存充裕时也不拦：那是「跑得慢」，不是「快挂了」。
 */
export function assessSystem(sample, config = {}) {
  const cfg = { ...DEFAULT_GUARD_CONFIG, ...(config ?? {}) }
  const reasons = []
  const loadLine = Math.max(0.1, num(cfg.systemGuardLoadPerCpu, 1.5))
  const memLine = Math.max(0.02, Math.min(0.5, num(cfg.systemGuardMemFreeRatio, 0.12)))
  const psiLine = Math.max(1, num(cfg.systemGuardPsiAvg10, 40))

  const perCpu = num(sample?.perCpu)
  const memRatio = num(sample?.memRatio)
  const pressure = []
  if (perCpu !== null && perCpu >= loadLine) pressure.push({ label: `负载 ${perCpu.toFixed(1)}/核`, hard: perCpu >= loadLine * 2 })
  for (const [key, label] of [['psiCpu', 'CPU 阻塞'], ['psiMem', '内存阻塞'], ['psiIo', 'IO 阻塞']]) {
    const value = num(sample?.[key])
    if (value !== null && value >= psiLine) pressure.push({ label: `${label} ${value.toFixed(0)}%`, hard: value >= psiLine * 2 })
  }

  // 内存是唯一的「独立触发项」：读不到就 fail-open，按空闲处理。
  let memHard = false
  let memSoft = false
  if (memRatio !== null) {
    if (memRatio <= memLine / 2) memHard = true
    else if (memRatio <= memLine) memSoft = true
  }

  let hard = memHard
  let soft = memSoft
  if (memRatio !== null) reasons.push(`可用内存 ${(memRatio * 100).toFixed(1)}%`)
  // 加重项只在内存也已吃紧时才计入：内存充裕 → 有压力也只当"偏忙"（soft 不升 hard）。
  if (memSoft || memHard) {
    for (const item of pressure) {
      reasons.push(item.label)
      if (item.hard && memHard) hard = true
    }
  } else if (memRatio === null) {
    // 内存读不到（非 Linux / 老内核）：退回旧的综合判定，不然护栏彻底失效。
    for (const item of pressure) {
      reasons.push(item.label)
      if (item.hard) hard = true
      else soft = true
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
      `当前机器内存吃紧（${assessment.reasons.join('、') || '系统繁忙'}）。别发起新的长命令、批量测试、截图或子智能体。`,
      '**但不要把活交回给用户**：继续用不占并发的步骤推进（读代码、pdsh_code_map / code_slice、pdsh_memory_search、pdsh_fetch），或把命令拆小；只有确实需要用户决策时才问他。',
    ].join('\n')
  }
  return [
    '## 系统负载保护',
    `当前可用内存偏低（${assessment.reasons.join('、') || '系统繁忙'}）。一次只做一件事：不要并发多条 pdsh_run、不要连续截图、不要跑整仓测试；长命令单条串行跑。`,
    '**忙只影响节奏，不影响你继续推进**：不要因为要等就停下来让用户自己写代码或自己开终端。',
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
 * 等一个并发槽，而不是立刻把「忙」丢回去。
 *
 * 立刻拒绝的后果不是"省了资源"，而是**打断了正在推进的任务**：模型拿不到执行通道，
 * 又不想瞎猜，只好把活交回给用户（"你自己跑一下这条命令"）。忙是暂时的，
 * 短暂等待通常就能拿到槽；只有等满预算才真拒绝。
 * sleep 可注入，测试不用真的等。
 */
export async function waitForSlot(gate, slot, workspace, { timeoutMs = 20_000, pollMs = 250, sleep } = {}) {
  const budget = Math.max(0, Number(timeoutMs) || 0)
  const pause = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const deadline = Date.now() + budget
  for (;;) {
    const ticket = gate.tryAcquire(slot, workspace)
    if (ticket.ok) return ticket
    if (Date.now() >= deadline) return ticket
    await pause(Math.min(pollMs, Math.max(1, deadline - Date.now())))
  }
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

/**
 * 按工作区记账的并发闸门。
 *
 * 为什么不能只用 createSlotGate：那是进程级全局单例，soft 档 maxExec=1 时，
 * 任何一个工作区跑一条长命令就独吞唯一槽位，其它工作区的任务只能干等——
 * 「一个工作区的任务把所有人卡住」正是这条路径。
 *
 * 这里每个工作区（root）各有一条配额，总量再受一个动态上限约束：
 *   - 单工作区：额度 = 全局额度，行为与旧版单槽一致（不放松对机器的保护）；
 *   - 多工作区：总上限随活跃工作区数增长，但封顶 systemGuardMaxExecGlobal，
 *     避免工作区一多就把机器叠爆。
 * 配额按「当前活跃工作区数」现算，所以不需要注册/注销工作区，也不留后台计时器。
 */
export function createWorkspaceGate(name, { perWorkspace = 1, globalMax = 6, leaseMs = 900_000 } = {}) {
  const active = new Map() // key → { workspace, at }
  let per = Math.max(1, Math.floor(num(perWorkspace, 1)))
  let ceiling = Math.max(1, Math.floor(num(globalMax, 6)))
  let lease = Math.max(1000, Math.floor(num(leaseMs, 900_000)))

  /**
   * 回收租约过期的槽。
   *
   * 没有这一步，一次没走到 finally 的调用（进程被超时 KILL、宿主异常、开发期热重载）
   * 会把槽永久占住——之后所有工作区收到"已有命令在跑"，却没有任何命令真的在跑，
   * 这就是最典型的"所有人干等一个已经不存在的任务"。lease 默认 15 分钟，
   * 比任何单次命令超时（上限 2 分钟）都长，不会误杀正在跑的长命令。
   */
  const reclaim = () => {
    const now = Date.now()
    for (const [key, entry] of active) {
      if (now - entry.at > lease) active.delete(key)
    }
  }

  /** 当前活跃工作区集合。 */
  const workspaces = () => new Set([...active.values()].map((entry) => entry.workspace))
  const heldIn = (workspace) => [...active.values()].filter((entry) => entry.workspace === workspace).length

  /**
   * 这次能拿到的总上限：per × 活跃工作区数（至少按 1 个工作区算），封顶 ceiling。
   * 注意「活跃工作区数」不含这次要进来的新工作区，所以要 +1 才有机会起步。
   */
  const dynamicLimit = () => {
    const known = Math.max(1, workspaces().size + 1)
    return Math.min(ceiling, per * known)
  }

  return {
    name,
    setLimit({ perWorkspace: nextPer, globalMax: nextGlobal, leaseMs: nextLease } = {}) {
      if (nextPer !== undefined) {
        const v = Math.floor(num(nextPer, per))
        if (v >= 1) per = v
      }
      if (nextGlobal !== undefined) {
        const v = Math.floor(num(nextGlobal, ceiling))
        if (v >= 1) ceiling = v
      }
      if (nextLease !== undefined) {
        const v = Math.floor(num(nextLease, lease))
        if (v >= 1000) lease = v
      }
      return { perWorkspace: per, globalMax: ceiling, leaseMs: lease }
    },
    get perWorkspace() {
      return per
    },
    get globalMax() {
      return ceiling
    },
    get size() {
      return active.size
    },
    /**
     * 尝试为某个工作区拿一个槽。返回：
     *   { ok: true }                       拿到
     *   { ok: false, reason: 'workspace' } 本工作区配额已满
     *   { ok: false, reason: 'global' }    总上限已满（别的/自己的工作区占着）
     * 分开两种原因是让调用方能说清"是你在占，还是别人在占"。
     */
    tryAcquire(key, workspace = 'default') {
      reclaim()
      const ws = String(workspace)
      if (heldIn(ws) >= per) return { ok: false, reason: 'workspace', limit: per }
      const limit = dynamicLimit()
      if (active.size >= limit) return { ok: false, reason: 'global', limit }
      active.set(String(key), { workspace: ws, at: Date.now() })
      return { ok: true, limit }
    },
    release(key) {
      active.delete(String(key))
    },
    snapshot() {
      reclaim()
      const now = Date.now()
      const byWorkspace = {}
      for (const entry of active.values()) {
        byWorkspace[entry.workspace] = (byWorkspace[entry.workspace] ?? 0) + 1
      }
      return {
        name,
        active: active.size,
        perWorkspace: per,
        globalMax: ceiling,
        dynamicLimit: dynamicLimit(),
        workspaces: byWorkspace,
        holders: [...active.entries()].map(([key, entry]) => ({
          key,
          workspace: entry.workspace,
          ageMs: now - entry.at,
        })),
      }
    },
  }
}
