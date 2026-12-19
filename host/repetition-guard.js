/**
 * 重复输出 / 重复思考熔断（本地、离线、零模型调用）。
 *
 * 这解决的是「模型自己停不下来」的那一类问题：答到一半开始复读同一段文字，
 * 或思维链绕进同一段推演里出不来。`pdsh_run` 的跳出护栏只拦**工具调用**，
 * 拦不住模型在**一次生成内部**原地打转；这类循环在流式阶段就能看出来——
 * 最后若干个字符/句子是同一个单元重复出来的。
 *
 * 这里挂的是宿主的 `agent/assistant-stream`（`text-delta` / `reasoning-delta`），
 * 逐帧累积一个会话的输出与思考缓冲，一旦判定「尾部是同一个单元连续重复」，
 * 就调用 `agent.cancel({ kind: 'hook', reason })` 中止这一轮生成。
 * 熔断后由 surface.js 在本轮结束时排一条「不要复述、直接给结论」的恢复指令，
 * 而不是把复读的垃圾继续蒸馏进记忆。
 *
 * 判据是确定性的纯字符串运算，不调模型、不联网；阈值刻意保守——宁可漏判
 * 也不能把正常文本里的偶发重复误杀。
 */

export const DEFAULT_REPEAT_GUARD_CONFIG = Object.freeze({
  repeatGuard: true,
  // 输出（text-delta）的判据：单元最短长度、最少连续重复次数、周期上限。
  // 单元最短 2：单字符（尤其数字 0 / 标点）在正常文本里密集出现（构建号、
  // 表格、列表），不能当复读证据——构建号尾段 `0000000000` 曾被误杀。
  repeatOutputMinUnit: 2,
  repeatOutputMinRepeats: 4,
  repeatOutputPeriodMax: 120,
  // 思考（reasoning-delta）比输出更容易出现合理重复（反复引用同一结论），阈值更宽。
  repeatThinkingMinUnit: 6,
  repeatThinkingMinRepeats: 5,
  repeatThinkingPeriodMax: 240,
  // 两个通道各自留多长的尾部做判据（字符）。
  repeatWindowChars: 4096,
  // 单次尝试里思考的字符上限，超限直接熔断（0 = 不按长度熔断，只按重复熔断）。
  // 默认关：长而有意义的推理不该被长度误杀。
  repeatThinkingMaxChars: 0,
  // 同一会话最多允许几次「重复熔断」的恢复轮次；超过就停，别让熔断变成新的循环。
  // 可自定义：模型恢复正常输出后计数会归零，所以这只是「一次连续复读」的预算。
  repeatRecoveryMaxRounds: 3,
})

const num = (value, fallback) => {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function normalize(config = {}) {
  const cfg = { ...DEFAULT_REPEAT_GUARD_CONFIG, ...(config ?? {}) }
  return {
    enabled: cfg.repeatGuard !== false,
    outputMinUnit: Math.max(1, num(cfg.repeatOutputMinUnit, DEFAULT_REPEAT_GUARD_CONFIG.repeatOutputMinUnit)),
    outputMinRepeats: Math.max(2, num(cfg.repeatOutputMinRepeats, DEFAULT_REPEAT_GUARD_CONFIG.repeatOutputMinRepeats)),
    outputPeriodMax: Math.max(1, num(cfg.repeatOutputPeriodMax, DEFAULT_REPEAT_GUARD_CONFIG.repeatOutputPeriodMax)),
    thinkingMinUnit: Math.max(1, num(cfg.repeatThinkingMinUnit, DEFAULT_REPEAT_GUARD_CONFIG.repeatThinkingMinUnit)),
    thinkingMinRepeats: Math.max(2, num(cfg.repeatThinkingMinRepeats, DEFAULT_REPEAT_GUARD_CONFIG.repeatThinkingMinRepeats)),
    thinkingPeriodMax: Math.max(1, num(cfg.repeatThinkingPeriodMax, DEFAULT_REPEAT_GUARD_CONFIG.repeatThinkingPeriodMax)),
    windowChars: Math.max(256, num(cfg.repeatWindowChars, DEFAULT_REPEAT_GUARD_CONFIG.repeatWindowChars)),
    thinkingMaxChars: Math.max(0, num(cfg.repeatThinkingMaxChars, DEFAULT_REPEAT_GUARD_CONFIG.repeatThinkingMaxChars)),
    recoveryMaxRounds: Math.max(0, Math.floor(num(cfg.repeatRecoveryMaxRounds, DEFAULT_REPEAT_GUARD_CONFIG.repeatRecoveryMaxRounds))),
  }
}

/**
 * 在一段文本的尾部找「同一单元连续重复」的证据。
 *
 * 只看尾部：`text` 的最后 `minRepeats` 个等长块是否完全一致，一致就把重复
 * 次数往前数。同时在**去掉空白**的文本上再查一次——`2/2/ 2/2/ 2/2/` 这种
 * 带空格的形式在原文上会被换行切开，去空白后就能命中。
 *
 * @returns {{unit: string, repeats: number, period: number, stripped: boolean} | null}
 */
// 单个数字/标点/空白不构成复读单元：`0000000000`（构建号）、`......`、
// `------` 在正常文本里密集出现，把它们当复读会误杀（实测构建号被熔断 2/100）。
// 只排除「整段都是同一个字符」这种平凡单元，不排除 `2/2/`、`答案是 42 号`
// 这类有结构的内容。判定放在 findRepetition 内部：即便调用方把 minUnit 设成 1，
// 这类单元也不会命中。
// 第二种平凡单元：**不含任何字母/数字**的结构单元。Markdown 表格分隔行
// （`|---|---|---|---|` 的 `|---`、`| --- | --- |`）、分隔线 `-----`、`====`、
// `......` 都会成片出现，但它们是排版语法，不是模型复读。
// 只排除「通篇标点/符号/空白」的单元；`2/2/`（含数字）、`结论。`（含文字）
// 这类有信息量的单元照旧能被判成复读。
const isTrivialUnit = (unit) =>
  !/[\p{L}\p{N}]/u.test(unit) || (/^(.)\1*$/u.test(unit) && /^[\d\p{P}\p{S}\s]$/u.test(unit[0]))

export function findRepetition(text, { minUnit = 1, minRepeats = 4, periodMax = 120 } = {}) {
  const run = (source) => {
    const n = source.length
    const minLen = Math.max(1, Number(minUnit))
    const repeats = Math.max(2, Number(minRepeats))
    const maxPeriod = Math.max(1, Number(periodMax))
    if (n < minLen * repeats) return null
    const limit = Math.min(maxPeriod, Math.floor(n / repeats))
    for (let period = minLen; period <= limit; period += 1) {
      const block = source.slice(n - period)
      if (isTrivialUnit(block)) continue
      const start = n - period * repeats
      let ok = true
      for (let k = 0; k < repeats; k += 1) {
        if (source.slice(start + k * period, start + (k + 1) * period) !== block) {
          ok = false
          break
        }
      }
      if (!ok) continue
      let count = repeats
      let pos = start
      while (pos - period >= 0 && source.slice(pos - period, pos) === block) {
        count += 1
        pos -= period
      }
      return { unit: block, repeats: count, period }
    }
    return null
  }

  const raw = run(String(text ?? ''))
  if (raw) return { ...raw, stripped: false }
  const compact = String(text ?? '').replace(/\s+/g, '')
  if (compact && compact !== String(text ?? '')) {
    const stripped = run(compact)
    if (stripped) return { ...stripped, stripped: true }
  }
  return null
}

/** 一个会话某一通道的判据参数。 */
const outputRules = (cfg) => ({
  minUnit: cfg.outputMinUnit,
  minRepeats: cfg.outputMinRepeats,
  periodMax: cfg.outputPeriodMax,
})
const thinkingRules = (cfg) => ({
  minUnit: cfg.thinkingMinUnit,
  minRepeats: cfg.thinkingMinRepeats,
  periodMax: cfg.thinkingPeriodMax,
})

/**
 * 创建一个流式复读检测器。每个会话一份状态，`start` / `end` 重置缓冲。
 *
 * 用法（在 `agent/assistant-stream` 监听里）：
 *   guard.observe(sid, frame)  → 命中返回 { kind, detection }，否则 null；
 *   命中时调用 `agent.cancel({ kind: 'hook', reason })`，
 *   再用 `guard.take(sid)` 在本轮结束时取走证据并复位。
 *
 * 不依赖任何宿主 API，纯函数 + Map，可单测。
 */
export function createRepeatGuard(config = {}, { now = () => Date.now() } = {}) {
  // 进程里同时开着多个会话/项目：阈值必须按会话取自己的配置，不能用一个
  // 全局 cfg（那会让别的项目的 /state 轮询把本会话的阈值改回默认）。
  let cfg = normalize(config)
  const sessionCfg = new Map() // sid -> normalized config
  const sessionCfgSource = new Map() // sid -> 原始配置对象（同一对象不重复 normalize）
  const sessions = new Map() // sid -> { text, think, tripped }
  const cfgOf = (sid) => sessionCfg.get(String(sid ?? 'default')) ?? cfg

  const stateOf = (sid) => {
    const id = String(sid ?? 'default')
    let state = sessions.get(id)
    if (!state) {
      state = { text: '', think: '', thinkTotal: 0, tripped: null }
      sessions.set(id, state)
    }
    return state
  }

  const clip = (value, c = cfg) => (value.length > c.windowChars ? value.slice(-c.windowChars) : value)

  return {
    configure(next = {}) {
      cfg = normalize(next)
    },
    /**
     * 给单个会话定阈值。会话所属项目的配置在 observation 之前就已知
     * （surface 在 stream/start 与每帧用它自己的 root 配置），所以这里按 sid
     * 覆盖全局默认，避免「另一个项目轮询一下就把本项目的设置改回 3」。
     */
    configureFor(sid, next = {}) {
      const id = String(sid ?? 'default')
      if (sessionCfgSource.get(id) === next) return // 同一个配置对象：别每帧都 normalize
      sessionCfgSource.set(id, next)
      sessionCfg.set(id, normalize(next))
    },
    get limit() {
      return cfg
    },
    limitOf(sid) {
      return cfgOf(sid)
    },
    /**
     * 一次尝试开始（frame.type === 'start'）：清掉上一轮的缓冲与**未被取走的**命中证据。
     *
     * 为什么在这里清：`end` 帧先于 turn/end 到达，所以 `end` 不能清（证据要留到
     * turn/end 才被取走）；但如果上一轮的证据没人取（比如那一轮不是以 hook 原因
     * 收尾），它必须在这里被清掉——否则 `tripped` 永远挂着，这个会话的检测就再也不会
     * 触发（observe 见到 tripped 就直接返回 null）。
     */
    start(sid) {
      const id = String(sid ?? 'default')
      const state = stateOf(id)
      state.text = ''
      state.think = ''
      state.thinkTotal = 0
      state.tripped = null
    },
    /**
     * 一次尝试结束（frame.type === 'end'）：缓冲作废，避免跨尝试拼接出假重复。
     * 命中的证据**保留**——它要到 turn/end 才被取走（end 帧先于 turn/end 到达）。
     */
    end(sid) {
      const id = String(sid ?? 'default')
      const state = sessions.get(id)
      if (state) {
        state.text = ''
        state.think = ''
        state.thinkTotal = 0
      }
    },
    /**
     * 处理一个 chunk 帧。`chunk` 是 StreamChunk；只有文本与思考增量进缓冲。
     * @returns {{kind: 'output'|'thinking', detection: object} | null}
     */
    observe(sid, frame) {
      const rules = cfgOf(sid)
      if (!rules.enabled) return null
      const chunk = frame?.chunk
      if (!chunk || chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return null
      const state = stateOf(sid)
      if (state.tripped) return null
      const delta = String(chunk.text ?? '')
      if (!delta) return null
      const thinking = chunk.type === 'reasoning-delta'
      const key = thinking ? 'think' : 'text'
      state[key] = clip(`${state[key]}${delta}`, rules)

      // 长度熔断（默认关）：长到离谱且没结案的思考也是一种崩溃，按上限掐断。
      // 计数用**累计**字符数，不用裁剪后的缓冲——缓冲只有 windowChars 那么长，
      // 上限比它还大时就永远触发不了（那是真 bug，不是保守）。
      if (thinking) {
        state.thinkTotal += delta.length
        if (rules.thinkingMaxChars > 0 && state.thinkTotal >= rules.thinkingMaxChars) {
          const detection = { unit: state.think.slice(-40), repeats: 0, period: 0, reason: 'thinking-too-long' }
          state.tripped = { kind: 'thinking', detection, at: now() }
          return { kind: 'thinking', detection }
        }
      }

      const detection = findRepetition(state[key], thinking ? thinkingRules(rules) : outputRules(rules))
      if (!detection) return null
      const kind = thinking ? 'thinking' : 'output'
      state.tripped = { kind, detection, at: now() }
      return { kind, detection }
    },
    /** 取走并复位一次命中的证据；没有命中返回 null。 */
    take(sid) {
      const state = sessions.get(String(sid ?? 'default'))
      const tripped = state?.tripped
      if (!tripped) return null
      state.tripped = null
      return tripped
    },
    /** 只读：当前会话的缓冲规模，用于诊断。 */
    snapshot(sid) {
      const c = sid === undefined ? cfg : cfgOf(sid)
      const state = sid === undefined ? null : sessions.get(String(sid ?? 'default'))
      return {
        enabled: c.enabled,
        sessions: sessions.size,
        windowChars: c.windowChars,
        output: { minUnit: c.outputMinUnit, minRepeats: c.outputMinRepeats, periodMax: c.outputPeriodMax },
        thinking: { minUnit: c.thinkingMinUnit, minRepeats: c.thinkingMinRepeats, periodMax: c.thinkingPeriodMax },
        thinkingMaxChars: c.thinkingMaxChars,
        recoveryMaxRounds: c.recoveryMaxRounds,
        textChars: state?.text.length ?? 0,
        thinkChars: state?.think.length ?? 0,
        tripped: state?.tripped ?? null,
      }
    },
    reset(sid) {
      if (sid === undefined) {
        sessions.clear()
        sessionCfg.clear()
        sessionCfgSource.clear()
      } else {
        sessions.delete(String(sid ?? 'default'))
        sessionCfg.delete(String(sid ?? 'default'))
        sessionCfgSource.delete(String(sid ?? 'default'))
      }
    },
  }
}

/**
 * 恢复预算的纯判定：熔断轮累加，模型恢复正常输出后归零。
 *
 * 「恢复」的判据不是看文案里有没有 completed，而是看这一轮**真的产出了正常输出**：
 * 不是熔断轮、没有出错、没有被用户/系统取消，且助手确实写了内容。这样恢复轮次
 * 一旦正常输出，计数立刻归零——不会让一次偶发复读烧掉后续所有预算。
 *
 * @returns {{reset:boolean, recover:boolean, exhausted:boolean, count:number, round:number, maxRounds:number}}
 */
export function repeatRecoveryDecision({ hit, reason, lastAssistant, used = 0, maxRounds = 3 } = {}) {
  const max = Number.isFinite(Number(maxRounds)) && Number(maxRounds) >= 0 ? Math.floor(Number(maxRounds)) : 3
  const spent = Number.isFinite(Number(used)) && Number(used) > 0 ? Math.floor(Number(used)) : 0
  if (hit) {
    const next = spent + 1
    return next <= max
      ? { reset: false, recover: true, exhausted: false, count: next, round: next, maxRounds: max }
      : { reset: false, recover: false, exhausted: true, count: 0, round: next, maxRounds: max }
  }
  const kind = String(reason ?? '')
  const interrupted = kind === 'aborted' || kind === 'cancelled' || kind === 'error'
  const hasOutput = String(lastAssistant ?? '').trim().length > 0
  return !interrupted && hasOutput
    ? { reset: true, recover: false, exhausted: false, count: 0, round: 0, maxRounds: max }
    : { reset: false, recover: false, exhausted: false, count: spent, round: 0, maxRounds: max }
}

/**
 * 把熔断证据拼成一句给模型的恢复指令（由 surface.js 排进续推）。
 * 刻意要求「换思路、不复述」，而不是让它接着上一次的文本继续——后者只会再复读一遍。
 */
export function repetitionRecoveryDirective({ kind = 'output', detection = {}, round = 1, maxRounds = 3 } = {}) {
  const label = kind === 'thinking' ? '思考' : '输出'
  const unit = String(detection.unit ?? '').slice(0, 60).replace(/\s+/g, ' ')
  const lines = [
    `[PowerDSH 重复熔断 ${round}/${maxRounds}] 上一轮的${label}陷入复读（同一单元「${unit || '（空）'}」连续重复 ${Number(detection.repeats) || '?'} 次），已被熔断中止，没有继续计费。`,
    '这一轮两条硬要求：',
    '1. 禁止复述上一轮的任何句子或推演——先把它当已丢弃，直接从「现在该做什么」开始；',
    '2. 思维链要短：有结论就写结论，需要推演只做一次，发现同一句话/同一个推理在绕圈就立刻停下来给结论或动手。',
  ]
  if (Number(maxRounds) > 1 && Number(round) >= Number(maxRounds)) {
    lines.push('3. 上一段仍复述的话，直接交付你已有的结论并停下，不要再展开。')
  }
  return lines.join('\n')
}

/** 给状态面板/诊断用的一行结论。 */
export function repeatGuardLine({ snapshot, kind = null } = {}) {
  if (!snapshot) return ''
  const tripped = kind ? snapshot.tripped ?? null : snapshot.tripped
  if (!tripped) return `重复熔断：开（缓冲 ${snapshot.thinkChars || snapshot.textChars || 0} 字，未命中）`
  return `重复熔断：命中 ${tripped.kind}（「${String(tripped.detection.unit ?? '').slice(0, 30)}」×${tripped.detection.repeats}）`
}
