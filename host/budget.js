/**
 * 预算真闸门：从「离线计量」升级成「到线就停」。
 *
 * 与 host/cost.js 的分工：cost.js 只记账（反事实省钱、峰谷、轮次分解），
 * 本模块负责按轮次做**控制**——把本轮 token / 模型调用 / 估算金额与三条
 * 预算线逐一比对，任一条到线就返回 `stop: true`，并产出可直接交给
 * `pdsh_issue {action:'ask'}` 的决策卡载荷（输入框上方可点选卡）。
 *
 * 三条线默认全关（0 = 不设限），打开任一条才生效。金额是按
 * DEFAULT_PRICES 对 usage 的离线估算，不是账单；每项都标 estimated。
 * 纯函数 + 本地台账，不联网、不调模型、不碰用户的 HEAD/索引。
 */
import path from 'node:path'

import { dshHome, nowIso, readJson, writeJson } from './core.js'
import { DEFAULT_PRICES } from './cost.js'

/** 三条预算线的默认配置（全关）；放进 DEFAULT_CONFIG 就能在设置页改。 */
export const DEFAULT_BUDGET_CONFIG = {
  budgetMaxTokens: 0, // 本轮总 token 上限（0 = 不限）
  budgetMaxCalls: 0, // 本轮模型调用次数上限（0 = 不限）
  budgetMaxYuan: 0, // 本轮估算金额上限（元，0 = 不限）
}

/** 决策卡上给用户的三个选项：加钱继续 / 本轮收尾 / 停掉自动续推。 */
export const BUDGET_OPTIONS = Object.freeze([
  '加预算继续本轮',
  '现在收尾（蒸馏并关任务）',
  '本轮先停，不续推',
])

/** 预算台账路径：<DSH_HOME>/powerdsh/budget.json。 */
export function budgetPath() {
  return path.join(dshHome(), 'powerdsh', 'budget.json')
}

const finite = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

/** 读取台账；坏文件收敛成空状态，不让一份坏 JSON 把闸门弄挂。 */
export async function readBudgetLedger() {
  const raw = await readJson(budgetPath(), null)
  if (!raw || typeof raw !== 'object') return emptyBudgetLedger()
  const rounds = Array.isArray(raw.rounds)
    ? raw.rounds.filter((r) => r && typeof r === 'object').slice(-100)
    : []
  return {
    version: 1,
    rounds,
    stops: finite(raw.stops),
    grants: finite(raw.grants),
    lastStopAt: String(raw.lastStopAt ?? ''),
  }
}

export function emptyBudgetLedger() {
  return { version: 1, rounds: [], stops: 0, grants: 0, lastStopAt: '' }
}

export async function writeBudgetLedger(store) {
  await writeJson(budgetPath(), {
    version: 1,
    rounds: Array.isArray(store?.rounds) ? store.rounds.slice(-100) : [],
    stops: finite(store?.stops),
    grants: finite(store?.grants),
    lastStopAt: String(store?.lastStopAt ?? ''),
  })
}

/**
 * 把一轮 usage 折算成闸门要用的三个量。
 *
 * 字段兼容 host/tokens.js 的 turnTokens 输出（inTokens/outTokens/cachedTokens/
 * reasoningTokens/toolCalls/calls）与宿主 usage 的别名（input/output/cacheRead）。
 * 金额按 DEFAULT_PRICES 拆三档：命中输入 hit、未命中输入 miss、输出 output。
 *
 * token 总数 = 未命中输入 + 命中输入 + 输出，**不把 reasoning 再加一遍**：
 * 多数 provider 的 completion_tokens 已经含推理，再加就是重复计账。
 * reasoning 单独列出（`reasoningTokens`），要「最坏口径」时用 `allTokens`。
 */
export function measureTurn(usage = {}, { prices = DEFAULT_PRICES } = {}) {
  const u = usage && typeof usage === 'object' ? usage : {}
  const pick = (...keys) => {
    for (const key of keys) {
      const n = Number(u[key])
      if (Number.isFinite(n) && n >= 0) return n
    }
    return 0
  }
  const inTokens = pick('inTokens', 'inputTokens', 'input', 'prompt_tokens', 'promptTokens')
  const outTokens = pick('outTokens', 'outputTokens', 'output', 'completion_tokens', 'completionTokens')
  const cachedTokens = pick('cachedTokens', 'cacheReadTokens', 'cacheRead', 'cached', 'cached_input_tokens')
  const reasoningTokens = pick('reasoningTokens', 'reasoning_tokens', 'reasoning', 'thinkingTokens', 'thoughts_tokens')
  const toolCalls = finite(pick('toolCalls', 'tools'))
  const calls = finite(pick('calls', 'modelCalls', 'requestCount')) || (u.found ? 1 : 0)
  const p = prices && typeof prices === 'object' ? prices : DEFAULT_PRICES
  const hit = finite(p.hit ?? DEFAULT_PRICES.hit)
  const miss = finite(p.miss ?? DEFAULT_PRICES.miss)
  const output = finite(p.output ?? DEFAULT_PRICES.output)
  const yuan = (cachedTokens * hit + inTokens * miss + outTokens * output) / 1000000
  const tokens = Math.round(inTokens + cachedTokens + outTokens)
  return {
    tokens,
    allTokens: tokens + Math.round(reasoningTokens),
    inTokens,
    outTokens,
    cachedTokens,
    reasoningTokens,
    calls,
    toolCalls,
    yuan,
    estimated: u.estimated !== false,
    prices: { hit, miss, output },
  }
}

/** 把累计量与三条线比对；任一条到线就停。0 / 负值 = 该条不设限。 */
export function checkBudget(used = {}, config = {}) {
  const limits = {
    tokens: Math.max(0, finite(config.budgetMaxTokens)),
    calls: Math.max(0, finite(config.budgetMaxCalls)),
    yuan: Math.max(0, finite(config.budgetMaxYuan)),
  }
  const actual = {
    tokens: finite(used.tokens),
    calls: finite(used.calls),
    yuan: Number(used.yuan) >= 0 && Number.isFinite(Number(used.yuan)) ? Number(used.yuan) : 0,
  }
  const hit = []
  if (limits.tokens > 0 && actual.tokens >= limits.tokens) hit.push('tokens')
  if (limits.calls > 0 && actual.calls >= limits.calls) hit.push('calls')
  if (limits.yuan > 0 && actual.yuan >= limits.yuan) hit.push('yuan')
  const blocked = limits.tokens > 0 || limits.calls > 0 || limits.yuan > 0
  return {
    stop: hit.length > 0,
    reasons: hit,
    blocked,
    limits,
    used: actual,
    remaining: {
      tokens: limits.tokens > 0 ? Math.max(0, limits.tokens - actual.tokens) : null,
      calls: limits.calls > 0 ? Math.max(0, limits.calls - actual.calls) : null,
      yuan: limits.yuan > 0 ? Math.max(0, limits.yuan - actual.yuan) : null,
    },
    ratio: {
      tokens: limits.tokens > 0 ? actual.tokens / limits.tokens : null,
      calls: limits.calls > 0 ? actual.calls / limits.calls : null,
      yuan: limits.yuan > 0 ? actual.yuan / limits.yuan : null,
    },
  }
}

/** 决策卡载荷：直接展开传给 pdsh_issue {action:'ask'}。 */
export function budgetDecisionCard(check, { root = '', taskId = '', round = null } = {}) {
  const reasonLabel = { tokens: 'token', calls: '模型调用', yuan: '估算金额' }
  const fmt = (key, value) => {
    if (key === 'yuan') return `${Number(value).toFixed(4)} 元`
    const n = Math.round(Number(value) || 0)
    return Number.isFinite(n) ? n.toLocaleString('en-US') : String(value)
  }
  const lines = [
    `本轮预算到线：${check.reasons.map((r) => reasonLabel[r] ?? r).join('、')}。`,
    ...check.reasons.map((r) => `- ${reasonLabel[r] ?? r}：${fmt(r, check.used[r])} / ${fmt(r, check.limits[r])}`),
    '金额按本地单价估算，不是账单；选「加预算继续」会开一轮新的计数窗口，不是把当前这一轮放行。',
  ]
  if (taskId) lines.push(`任务：${taskId}`)
  return {
    title: '预算到线：继续、收尾还是停？',
    question: lines.join('\n'),
    options: [...BUDGET_OPTIONS],
    context: JSON.stringify({
      kind: 'budget-gate',
      root: String(root ?? ''),
      taskId: String(taskId ?? ''),
      round: round ?? null,
      reasons: check.reasons,
      limits: check.limits,
      used: check.used,
      estimated: true,
    }),
  }
}

/**
 * 一轮结束的闸门入口：累加本轮用量 → 判定 → 落台账 → 到线给决策卡载荷。
 *
 * `store` 是 readBudgetLedger() 的返回值；`accumulated` 可传本轮此前已计的
 * 用量（同一轮多次判定不会把计数清零），新开一轮不传即从 0 起。
 * `grant` 为 true 表示用户在决策卡上选了「加预算继续」，只记一次授权，
 * 不在这里放行——放行由新一轮的判定完成。
 */
export function applyBudgetGate(store, usage = {}, config = {}, { accumulated = null, root = '', taskId = '', round = null, grant = false, at = nowIso() } = {}) {
  const measured = measureTurn(usage)
  const base = accumulated && typeof accumulated === 'object'
    ? {
        tokens: finite(accumulated.tokens),
        calls: finite(accumulated.calls),
        yuan: finite(accumulated.yuan),
      }
    : { tokens: 0, calls: 0, yuan: 0 }
  const used = {
    tokens: base.tokens + measured.tokens,
    calls: base.calls + measured.calls,
    yuan: base.yuan + measured.yuan,
  }
  const check = checkBudget(used, config)
  const next = {
    version: 1,
    rounds: [
      ...(Array.isArray(store?.rounds) ? store.rounds : []),
      {
        at: String(at),
        root: String(root ?? ''),
        taskId: String(taskId ?? ''),
        round: round ?? null,
        ...measured,
        totalTokens: used.tokens,
        totalCalls: used.calls,
        totalYuan: used.yuan,
        stop: check.stop,
        reasons: check.reasons,
        grant: grant === true,
      },
    ].slice(-100),
    stops: finite(store?.stops) + (check.stop ? 1 : 0),
    grants: finite(store?.grants) + (grant === true ? 1 : 0),
    lastStopAt: check.stop ? String(at) : String(store?.lastStopAt ?? ''),
  }
  return {
    store: next,
    check,
    used,
    measured,
    decisionCard: check.stop ? budgetDecisionCard(check, { root, taskId, round }) : null,
  }
}

/** 面板 /state 用的一行投影：预算线、当前用量、停过几次。 */
export function budgetSummary(store, config = {}) {
  const last = Array.isArray(store?.rounds) && store.rounds.length ? store.rounds[store.rounds.length - 1] : null
  return {
    enabled: checkBudget({}, config).blocked,
    limits: {
      tokens: Math.max(0, finite(config.budgetMaxTokens)),
      calls: Math.max(0, finite(config.budgetMaxCalls)),
      yuan: Math.max(0, finite(config.budgetMaxYuan)),
    },
    lastUsed: last
      ? { tokens: finite(last.totalTokens), calls: finite(last.totalCalls), yuan: finite(last.totalYuan), estimated: true }
      : { tokens: 0, calls: 0, yuan: 0, estimated: true },
    stops: finite(store?.stops),
    grants: finite(store?.grants),
    lastStopAt: String(store?.lastStopAt ?? ''),
  }
}
