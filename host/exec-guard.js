/**
 * pdsh_run 跳出护栏（本地、离线、零模型调用）。
 *
 * 单次超时只解决"一条命令卡死"；模型还可能把同一条失败命令反复重发几十次，
 * 或者连续换着花样失败却原地打转。这里在工具入口按 shell+code+cwd 记账：
 *   1. 同一命令在窗口内重复 ≥ 阈值 → 拒绝，提示换思路；
 *   2. 连续失败/超时 ≥ 阈值        → 拒绝，提示先诊断再继续。
 *
 * 成功会重置连续失败计数；重复计数随时间滑动过期。所有状态按会话 key 隔离，
 * 进程重启即清空（这类护栏只需防单次对话内的死循环，不需要持久化）。
 */

export const DEFAULT_EXEC_GUARD_CONFIG = Object.freeze({
  execLoopGuard: true,
  // 同一命令在窗口内最多执行几次（第 N+1 次被拒）。
  execRepeatMax: 3,
  execRepeatWindowMs: 120_000,
  // 连续失败/超时几次后跳出（成功清零）。
  execFailStreakMax: 5,
})

const positiveInt = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback
}

function normalize(config = {}) {
  const cfg = { ...DEFAULT_EXEC_GUARD_CONFIG, ...(config ?? {}) }
  return {
    enabled: cfg.execLoopGuard !== false,
    repeatMax: positiveInt(cfg.execRepeatMax, DEFAULT_EXEC_GUARD_CONFIG.execRepeatMax),
    windowMs: positiveInt(cfg.execRepeatWindowMs, DEFAULT_EXEC_GUARD_CONFIG.execRepeatWindowMs),
    failStreakMax: positiveInt(cfg.execFailStreakMax, DEFAULT_EXEC_GUARD_CONFIG.execFailStreakMax),
  }
}

/** 稳定命令指纹：shell + 代码原文 + cwd。代码原样进 key（不截断），避免两条长命令撞车。 */
export function commandKey({ shell, code, cwd } = {}) {
  return JSON.stringify([String(shell ?? ''), String(code ?? ''), String(cwd ?? '')])
}

/** 摘要给模型看的命令首行（去掉换行，截到 80 字符）。 */
export function commandDigest(code, max = 80) {
  const one = String(code ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(' | ')
  return one.length > max ? `${one.slice(0, max)}…` : one || '(空)'
}

/**
 * 创建一个记账器。每个会话一个 state；时钟可注入便于测试。
 * 返回的三个方法都是同步的，调用方在 runProgram 前后各调一次。
 */
export function createExecGuard(config = {}, { now = () => Date.now() } = {}) {
  let cfg = normalize(config)
  const sessions = new Map() // key → { repeats: Map<cmdKey, number[]>, streak: number }

  const stateOf = (key) => {
    const id = String(key ?? 'default')
    let state = sessions.get(id)
    if (!state) {
      state = { repeats: new Map(), streak: 0 }
      sessions.set(id, state)
    }
    return state
  }

  const prune = (state, at) => {
    const cutoff = at - cfg.windowMs
    for (const [k, times] of state.repeats) {
      const kept = times.filter((t) => t > cutoff)
      if (kept.length) state.repeats.set(k, kept)
      else state.repeats.delete(k)
    }
  }

  return {
    configure(next = {}) {
      cfg = normalize(next)
    },
    get limit() {
      return cfg
    },
    /**
     * 执行前检查。命中重复或连续失败返回 { blocked: true, reason, ... }；
     * 否则 { blocked: false } 并把这次执行记进重复窗口。
     */
    check({ key, shell, code, cwd } = {}) {
      if (!cfg.enabled) return { blocked: false }
      const at = now()
      const state = stateOf(key)
      prune(state, at)
      const digest = commandDigest(code)
      const fingerprint = commandKey({ shell, code, cwd })

      if (state.streak >= cfg.failStreakMax) {
        return {
          blocked: true,
          kind: 'fail-streak',
          reason: `连续 ${state.streak} 条命令失败或超时（上限 ${cfg.failStreakMax}）`,
          digest,
          hint: '先停下来诊断：换一条只读的最小命令确认环境，再决定下一步；不要继续重试同一类命令。',
        }
      }

      const times = state.repeats.get(fingerprint) ?? []
      if (times.length >= cfg.repeatMax) {
        return {
          blocked: true,
          kind: 'repeat',
          reason: `同一条命令在 ${Math.round(cfg.windowMs / 1000)} 秒内已执行 ${times.length} 次（上限 ${cfg.repeatMax}）`,
          digest,
          hint: '这条命令没在推进：改成不同的命令/参数、换 shell，或先查明它为什么反复出现。',
        }
      }

      state.repeats.set(fingerprint, [...times, at])
      return { blocked: false }
    },
    /**
     * 执行后记账。timedOut / error / 非零 code 都算失败；成功清零连败计数。
     */
    record({ key, shell, code, cwd, result = {} } = {}) {
      if (!cfg.enabled) return
      const state = stateOf(key)
      const failed = Boolean(result.timedOut || result.error || (result.code !== null && result.code !== undefined && result.code !== 0))
      state.streak = failed ? state.streak + 1 : 0
    },
    /** 给状态面板/调试用。 */
    snapshot(key) {
      const state = key === undefined ? null : sessions.get(String(key))
      return {
        enabled: cfg.enabled,
        repeatMax: cfg.repeatMax,
        windowMs: cfg.windowMs,
        failStreakMax: cfg.failStreakMax,
        sessions: key === undefined ? sessions.size : undefined,
        streak: state?.streak ?? 0,
        trackedCommands: state?.repeats.size ?? 0,
      }
    },
    reset(key) {
      if (key === undefined) sessions.clear()
      else sessions.delete(String(key))
    },
  }
}

/** 把 check 的拒绝结果拼成人读的中文提示。 */
export function formatBlocked(blocked, guardLine = '') {
  if (!blocked?.blocked) return ''
  const lines = [
    `[执行护栏：拒绝执行] ${blocked.reason}`,
    `命令：${blocked.digest}`,
    blocked.hint,
  ]
  if (guardLine) lines.push(guardLine)
  return lines.join('\n')
}
