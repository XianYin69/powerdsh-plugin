/**
 * 反思增强的自动回归闭环（人在回路旁）：人设目标和满意判据，模型自己转。
 *
 * 不是回滚，也不是逐轮点确认：
 *   · 人：设目标、设满意判据（判据命令 + 最大轮次 + 无进展阈值）、随时叫停；
 *   · 模型：每轮自动跑判据 → 按失败尾巴修正 → 再跑判据，直到连续 N 轮全绿；
 *   · 陷入僵局（连续 M 轮无进展 / 判据反复红同一处 / 超过最大轮次）：停下并产
 *     一张 pdsh_issue 卡片交人拍板，不无限转。
 *
 * 默认关（config.regressionEnabled === true 才跑），纯逻辑 + 本地台账，fail-open：
 * 判据执行异常记为失败而不抛出，任何状态迁移都不删数据、不自动回滚。
 *
 * 同一文件保留过程时间线（collectTimeline / renderTimeline），供 digest.js 复用。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { exists, nowIso, pdshDir, readJson, run, writeText } from './core.js'
import { shellFor, tailOf } from './quality.js'

/** 轮次状态机：open → checking → revising → verified / blocked / stopped。 */
export const REGRESSION_STATUSES = Object.freeze(['open', 'checking', 'revising', 'verified', 'blocked', 'stopped'])
export const REGRESSION_TRANSITIONS = Object.freeze({
  open: Object.freeze(['checking', 'stopped']),
  checking: Object.freeze(['revising', 'verified', 'blocked', 'stopped']),
  revising: Object.freeze(['checking', 'verified', 'blocked', 'stopped']),
  verified: Object.freeze([]),
  blocked: Object.freeze(['checking', 'stopped']),
  stopped: Object.freeze(['checking']),
})

export const DEFAULT_REGRESSION_CONFIG = Object.freeze({
  regressionEnabled: false,
  regressionCommand: '',
  regressionMaxRounds: 8,
  regressionNoProgressRounds: 3,
  regressionSameSignatureRounds: 3,
  regressionConsecutiveGreen: 2,
  regressionTimeoutMs: 120000,
})

export const REGRESSION_FILE = 'regression.json'
export const regressionPath = (root) => path.join(pdshDir(root), REGRESSION_FILE)
const MAX_EVENTS = 500

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
const short = (value, max = 200) => {
  const text = clean(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}
const int = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/**
 * 配置归一：同时吃「配置形状」(regressionCommand/regressionMaxRounds…) 和
 * 「满意标准形状」(command/maxRounds…)，只落一套规范键，免得默认值把另一次归一
 * 过的标准盖成空串（曾把 command 读回成 ''）。
 */
function toCanonicalCriteria(source) {
  const out = {}
  if (!source || typeof source !== 'object') return out
  const pairs = [
    ['command', ['regressionCommand', 'command']],
    ['maxRounds', ['regressionMaxRounds', 'maxRounds']],
    ['noProgressRounds', ['regressionNoProgressRounds', 'noProgressRounds']],
    ['sameSignatureRounds', ['regressionSameSignatureRounds', 'sameSignatureRounds']],
    ['consecutiveGreen', ['regressionConsecutiveGreen', 'consecutiveGreen']],
    ['timeoutMs', ['regressionTimeoutMs', 'timeoutMs']],
    ['enabled', ['regressionEnabled', 'enabled']],
  ]
  for (const [key, aliases] of pairs) {
    for (const alias of aliases) {
      const value = source[alias]
      if (value !== undefined && value !== null) {
        out[key] = value
        break
      }
    }
  }
  return out
}

/** 人在回路旁设定的满意标准：判据命令 + 最大轮次 + 无进展阈值 + 连续绿轮数。 */
export function satisfactionCriteria(config = {}, overrides = {}) {
  const merged = {
    ...DEFAULT_REGRESSION_CONFIG,
    ...toCanonicalCriteria(config),
    ...toCanonicalCriteria(overrides),
  }
  return {
    command: clean(merged.command),
    maxRounds: int(merged.maxRounds, DEFAULT_REGRESSION_CONFIG.regressionMaxRounds),
    noProgressRounds: int(merged.noProgressRounds, DEFAULT_REGRESSION_CONFIG.regressionNoProgressRounds),
    sameSignatureRounds: int(merged.sameSignatureRounds, DEFAULT_REGRESSION_CONFIG.regressionSameSignatureRounds),
    consecutiveGreen: int(merged.consecutiveGreen, DEFAULT_REGRESSION_CONFIG.regressionConsecutiveGreen),
    timeoutMs: int(merged.timeoutMs, DEFAULT_REGRESSION_CONFIG.regressionTimeoutMs),
    enabled: merged.enabled === true,
  }
}

/** 从失败尾巴里抽一个稳定指纹，用来判「判据是不是反复红在同一处」。 */
export function failureSignature(result) {
  if (!result || result.ok !== false) return ''
  const text = String(result.tail ?? result.error ?? result.stderr ?? '').trim()
  if (!text) return `exit:${result.exitCode ?? 'unknown'}`
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
  // 优先取带文件/行号/断言的那一句，其次取第一条非空错误行。
  const anchor = lines.find((line) => /(?:Error|Assertion|FAIL|✖|not ok|at\s+\S+:\d+|\.mjs:\d+|\.js:\d+)/i.test(line)) || lines[0]
  return short(anchor.replace(/\s+\d+ms\b/g, '').replace(/\b\d{4}-\d{2}-\d{2}T[^\s]+/g, ''), 160)
}

/** 判据结果归一：不把「没命令 / 没跑 / 抛异常」当成绿。 */
export function normalizeCriteria(result, { command = '', now = nowIso() } = {}) {
  if (!result || typeof result !== 'object') {
    return {
      ran: true,
      ok: false,
      command,
      exitCode: 1,
      tail: 'criteria runner returned no result',
      signature: 'no-result',
      at: now,
    }
  }
  const ok = result.ok === true && result.exitCode !== 1 && result.failed !== true
  const tail = String(result.tail ?? result.stderr ?? result.stdout ?? result.error ?? '').trim()
  const signature = ok ? '' : failureSignature({ ...result, ok: false, tail })
  return {
    ran: result.ran !== false,
    ok,
    command: clean(result.command || command),
    exitCode: Number.isFinite(Number(result.exitCode)) ? Number(result.exitCode) : ok ? 0 : 1,
    tail: short(tail, 1200),
    signature,
    at: now,
  }
}

/** 供注入的本地判据执行器：跑 config.regressionCommand，异常也返回失败结果。 */
export async function defaultCriteriaRunner(root, { criteria, exec = run } = {}) {
  const command = clean(criteria?.command)
  if (!command) {
    return { ran: false, ok: false, command: '', exitCode: 1, tail: '没有满意判据命令（regressionCommand 为空）' }
  }
  const [bin, args] = shellFor(command)
  try {
    const result = await exec(bin, args, { cwd: root, timeout: criteria?.timeoutMs || DEFAULT_REGRESSION_CONFIG.regressionTimeoutMs })
    return {
      ran: true,
      ok: Boolean(result?.ok),
      command,
      exitCode: result?.code ?? (result?.ok ? 0 : 1),
      tail: tailOf(result, 1200),
    }
  } catch (error) {
    return { ran: true, ok: false, command, exitCode: 1, tail: String(error?.message ?? error) }
  }
}

/** 状态迁移：不合法就给可执行的下一步，绝不静默改状态。 */
export function canTransition(from, to) {
  const cur = String(from ?? '')
  const target = String(to ?? '')
  if (!REGRESSION_STATUSES.includes(target)) return { ok: false, reason: `unknown status ${target}` }
  if (cur === target) return { ok: true, noop: true }
  const allowed = REGRESSION_TRANSITIONS[cur] || []
  if (allowed.includes(target)) return { ok: true }
  return { ok: false, reason: `${cur} → ${target} 不允许；从 ${cur} 可到 ${allowed.join('/') || '终点'}` }
}

export function emptyLedger(root, { config = {}, goal = '', now = nowIso() } = {}) {
  return {
    version: 1,
    root: path.resolve(root),
    enabled: false,
    status: 'open',
    goal: clean(goal),
    criteria: satisfactionCriteria(config),
    round: 0,
    consecutiveGreen: 0,
    noProgress: 0,
    sameSignature: 0,
    lastSignature: '',
    rounds: [],
    issue: null,
    stoppedBy: null,
    createdAt: now,
    updatedAt: now,
  }
}

/** 台账读回：坏文件收敛成空台账，不把既有内容删掉（写盘前先备份原文件）。 */
export async function readRegressionLedger(root) {
  const raw = await readJson(regressionPath(root), null)
  if (!raw || typeof raw !== 'object') return null
  return {
    ...emptyLedger(root),
    ...raw,
    criteria: satisfactionCriteria(raw.criteria || {}),
    rounds: Array.isArray(raw.rounds) ? raw.rounds : [],
  }
}

export async function writeRegressionLedger(root, ledger) {
  const file = regressionPath(root)
  // 不删数据：坏 JSON 先改名为 .broken-<ts> 留档，再写新台账。
  if (await exists(file)) {
    const current = await fs.readFile(file, 'utf8').catch(() => '')
    try {
      JSON.parse(current)
    } catch {
      await fs.rename(file, `${file}.broken-${Date.now()}`).catch(() => {})
    }
  }
  await fs.mkdir(path.dirname(file), { recursive: true })
  await writeText(file, `${JSON.stringify(ledger, null, 2)}\n`)
  return file
}

/** 人设目标和满意判据，开启自动回归；默认关，必须显式 enabled。 */
export function configureRegression(ledger, { goal, criteria = {}, config = {}, enabled, now = nowIso(), by = 'human' } = {}) {
  const base = ledger || emptyLedger('')
  const nextCriteria = satisfactionCriteria({ ...base.criteria, ...config }, criteria)
  const isEnabled = enabled === undefined ? (config?.regressionEnabled === true || criteria?.enabled === true) : enabled === true
  return {
    ...base,
    enabled: isEnabled,
    goal: goal !== undefined ? clean(goal) : base.goal,
    criteria: { ...nextCriteria, enabled: isEnabled },
    updatedAt: now,
    configuredBy: clean(by) || 'human',
  }
}

/**
 * 显式状态迁移（含人工随时叫停）；不删历史轮次。
 *
 * 迁移留痕：叫停是人做的动作，必须带人（by），否则拒绝——可审计，不静默改状态。
 */
export function transitionRegression(ledger, to, { reason = '', by = '', now = nowIso() } = {}) {
  const verdict = canTransition(ledger?.status, to)
  if (!verdict.ok) return { ok: false, reason: verdict.reason }
  const actor = clean(by)
  if (to === 'stopped' && !actor) {
    return { ok: false, reason: 'stopped 需要人拍板：请带 by（谁叫停的）再迁移' }
  }
  if (verdict.noop) return { ok: true, ledger, noop: true }
  const next = {
    ...ledger,
    status: to,
    updatedAt: now,
    ...(to === 'stopped' ? { stoppedBy: clean(by) || 'human', stopReason: clean(reason) } : {}),
    ...(to === 'blocked' ? { issue: ledger.issue ?? buildIssue(ledger, reason) } : {}),
  }
  return { ok: true, ledger: next }
}

/** 开始一轮检查：open / revising / blocked / stopped（人重启）→ checking。 */
export function beginCheck(ledger, { now = nowIso() } = {}) {
  if (ledger?.enabled !== true && ledger?.criteria?.enabled !== true) {
    return { ok: false, reason: '回归默认关：先把 regressionEnabled 设为 true 并设满意判据', ledger }
  }
  return transitionRegression(ledger, 'checking', { now })
}

/** 每轮记录四件事：上次产出 / 判据结果 / 修正项 / 本轮判据。 */
export function makeRound(ledger, { previousOutput = '', criteriaResult, revision = [], nextCriteria = '', now = nowIso() } = {}) {
  const round = (Number(ledger?.round) || 0) + 1
  const normalized = normalizeCriteria(criteriaResult, { command: ledger?.criteria?.command })
  const revisions = (Array.isArray(revision) ? revision : [revision])
    .map((item) => clean(typeof item === 'string' ? item : item?.text ?? item?.summary))
    .filter(Boolean)
  const signature = normalized.ok ? '' : normalized.signature
  const lastSignature = String(ledger?.lastSignature ?? '')
  const sameSignature = signature && signature === lastSignature ? (Number(ledger?.sameSignature) || 0) + 1 : signature ? 1 : 0
  const progress = normalized.ok || (revisions.length > 0 && signature !== lastSignature)
  return {
    round,
    at: now,
    previousOutput: short(previousOutput || ledger?.rounds?.at(-1)?.nextCriteria || ledger?.goal || '（无）', 400),
    criteriaResult: normalized,
    revision: revisions,
    nextCriteria: clean(nextCriteria),
    signature,
    progress,
    sameSignature,
  }
}

/** 陷入僵局时产出的 pdsh_issue 卡片参数（纯数据，由宿主交给 pdsh_issue）。 */
export function buildIssue(ledger, reason = '') {
  const c = ledger?.criteria || satisfactionCriteria()
  const last = Array.isArray(ledger?.rounds) ? ledger.rounds.at(-1) : null
  const why = reason || (last?.criteriaResult?.signature
    ? `判据连续红在同一处：${last.criteriaResult.signature}`
    : '连续多轮没有进展，或已达最大轮次上限')
  return {
    action: 'ask',
    title: '自动回归陷入僵局，请拍板',
    question: `自动回归在第 ${ledger?.round ?? 0} 轮停下：${why}。目标：${ledger?.goal || '（未填写）'}。`,
    options: [
      '我来修正目标或满意判据后重启',
      '接受当前结果，停止回归',
      '放宽无进展阈值再试几轮',
    ],
    context: `判据命令：${c.command || '（未设置）'}；最大轮次 ${c.maxRounds}；无进展阈值 ${c.noProgressRounds}；最近失败尾巴：${short(last?.criteriaResult?.tail, 300) || '（无）'}`,
  }
}

/**
 * 结束一轮检查：判据绿 → 累计连续绿；连续 N 轮全绿且无未修项 → verified；
 * 红 → 记修正项与指纹；连续 M 轮无进展 / 反复红同一处 / 超轮次 → blocked + issue。
 * 自动流转，不需要人逐轮确认。
 */
export function finishCheck(ledger, sample = {}, { now = nowIso() } = {}) {
  if (String(ledger?.status) !== 'checking') {
    return { ok: false, reason: `finishCheck 只接受 checking，当前 ${ledger?.status}`, ledger }
  }
  const criteria = ledger.criteria || satisfactionCriteria()
  const round = makeRound(ledger, { ...sample, now })
  const rounds = [...(Array.isArray(ledger.rounds) ? ledger.rounds : []), round]
  const consecutiveGreen = round.criteriaResult.ok ? (Number(ledger.consecutiveGreen) || 0) + 1 : 0
  const noProgress = round.progress ? 0 : (Number(ledger.noProgress) || 0) + 1
  const nextCriteria = round.nextCriteria || (round.criteriaResult.ok
    ? `复跑 ${criteria.command} 确认稳定性`
    : `按修正项修改后复跑 ${criteria.command}`)

  let base = {
    ...ledger,
    round: round.round,
    consecutiveGreen,
    noProgress,
    lastSignature: round.signature,
    sameSignature: round.sameSignature,
    rounds,
  }

  let reason = ''
  if (consecutiveGreen >= criteria.consecutiveGreen && round.revision.length === 0) {
    base = { ...base, status: 'verified', issue: null }
  } else if (round.round >= criteria.maxRounds) {
    reason = `已达最大轮次 ${criteria.maxRounds}`
  } else if (noProgress >= criteria.noProgressRounds) {
    reason = `连续 ${noProgress} 轮无进展`
  } else if (round.sameSignature >= (criteria.sameSignatureRounds || DEFAULT_REGRESSION_CONFIG.regressionSameSignatureRounds)) {
    reason = `判据反复红在同一处：${round.signature}`
  }

  if (reason) {
    const blocked = { ...base, status: 'blocked' }
    blocked.issue = buildIssue(blocked, reason)
    return { ok: true, ledger: blocked, round, converged: false, blocked: true, reason }
  }
  if (base.status === 'verified') {
    return { ok: true, ledger: base, round, converged: true, blocked: false }
  }
  return { ok: true, ledger: { ...base, status: 'revising', nextCriteria }, round, converged: false, blocked: false }
}

/** 自动推进一轮：执行判据 → 生成修正项 → 状态流转，全程不向人要确认。 */
export async function runRegressionRound(root, ledger, options = {}) {
  const now = options.now || Date.now()
  const at = new Date(now).toISOString()
  const started = beginCheck(ledger, { now: at })
  if (!started.ok) return { ok: false, reason: started.reason, ledger }
  const criteria = { ...(ledger.criteria || satisfactionCriteria()), ...(options.criteria || {}) }
  const runner = options.criteriaRunner || ((ctx) => defaultCriteriaRunner(root, ctx))
  const revise = options.revise || (() => [])

  let criteriaResult
  try {
    criteriaResult = await runner({ root, ledger: started.ledger, criteria })
  } catch (error) {
    criteriaResult = { ran: true, ok: false, exitCode: 1, tail: String(error?.message ?? error) }
  }
  const normalized = normalizeCriteria(criteriaResult, { command: criteria.command, now: at })
  let revision = []
  if (!normalized.ok) {
    try {
      revision = await revise({ root, ledger: started.ledger, criteriaResult: normalized, criteria })
    } catch (error) {
      revision = [`修正项生成失败：${String(error?.message ?? error)}`]
    }
  }
  const checked = { ...started.ledger, criteria }
  return finishCheck(checked, {
    previousOutput: options.previousOutput,
    criteriaResult: normalized,
    revision,
    nextCriteria: options.nextCriteria,
    now: at,
  })
}

/** 持续自动迭代直到收敛 / 僵局 / 人工叫停；有硬上限，绝不无限转。 */
export async function runUntilConverged(root, ledger, options = {}) {
  const maxSteps = Math.max(1, int(options.maxSteps, (ledger?.criteria?.maxRounds || 8) + 2))
  let current = ledger
  const history = []
  for (let i = 0; i < maxSteps; i += 1) {
    if (options.shouldStop?.({ ledger: current, step: i })) {
      return { ok: true, ledger: transitionRegression(current, 'stopped', { by: clean(options.stoppedBy) || 'human', now: new Date().toISOString() }).ledger, history, stopped: true }
    }
    const step = await runRegressionRound(root, current, options)
    if (!step.ok) return { ok: false, reason: step.reason, ledger: current, history }
    current = step.ledger
    history.push(step.round)
    if (current.status === 'verified' || current.status === 'blocked' || current.status === 'stopped') {
      return { ok: true, ledger: current, history, converged: current.status === 'verified', blocked: current.status === 'blocked' }
    }
  }
  return { ok: true, ledger: current, history, exhausted: true }
}

/** 投给模型的每轮修正指令（人在回路旁：人定标准，模型自己转）。 */
export function regressionDirective(ledger) {
  const c = ledger?.criteria || satisfactionCriteria()
  const last = Array.isArray(ledger?.rounds) ? ledger.rounds.at(-1) : null
  return [
    '## 自动回归闭环（人在回路旁）',
    `- 目标：${ledger?.goal || '（未填写）'}`,
    `- 满意判据：\`${c.command || '（未设置）'}\`；连续 ${c.consecutiveGreen} 轮全绿且无未修项即收敛；最多 ${c.maxRounds} 轮`,
    `- 当前：状态 ${ledger?.status || 'open'}，第 ${ledger?.round || 0} 轮，连续绿 ${ledger?.consecutiveGreen || 0}，无进展 ${ledger?.noProgress || 0}`,
    last?.criteriaResult?.tail ? `- 上次判据失败尾巴：${short(last.criteriaResult.tail, 300)}` : '',
    last?.revision?.length ? `- 上轮修正项：${last.revision.join('；')}` : '',
    '- 每轮自动跑判据、按修正项改、再跑判据，不逐轮要人确认；连续无进展或反复红同一处就停下交 pdsh_issue。',
    '- 人可以随时叫停或修改满意标准；不要自动回滚、不要删数据。',
  ].filter(Boolean).join('\n')
}

/** 人随时叫停：只改状态，不删任何轮次记录。 */
export async function stopRegression(root, { by = 'human', reason = '', now = nowIso() } = {}) {
  const ledger = await readRegressionLedger(root)
  if (!ledger) return { ok: false, reason: 'no regression ledger to stop' }
  const verdict = transitionRegression(ledger, 'stopped', { by, reason, now })
  if (!verdict.ok) return verdict
  await writeRegressionLedger(root, verdict.ledger)
  return { ok: true, ledger: verdict.ledger, file: regressionPath(root) }
}

/** 人调整满意标准（目标 / 判据命令 / 最大轮次 / 无进展阈值）；不删历史。 */
export async function setSatisfactionCriteria(root, { goal, criteria = {}, config = {}, by = 'human', now = nowIso() } = {}) {
  const ledger = (await readRegressionLedger(root)) || emptyLedger(root)
  const next = configureRegression(ledger, { goal, criteria, config, enabled: ledger.enabled, by, now })
  next.updatedAt = now
  await writeRegressionLedger(root, next)
  return { ok: true, ledger: next, file: regressionPath(root) }
}

// ------------------------------------------------------------- 过程时间线

/** 事件类型：一眼看出这条痕迹是谁留下的。 */
export const TIMELINE_KINDS = Object.freeze([
  'task', 'journal', 'issue', 'ticket', 'quality', 'reflect', 'digest', 'regression',
])

function inWindow(at, since, until) {
  if (!at) return true
  const ms = Date.parse(String(at))
  if (!Number.isFinite(ms)) return true
  if (since && ms < since) return false
  if (until && ms > until) return false
  return true
}

/** 从流水 Markdown 里抽 `### ` 开头的轮次段，保留一行摘要。 */
function journalEvents(text, source, taskId) {
  const out = []
  const content = String(text ?? '')
  const head = content.split(/\n(?=### )/)
  const date = path.basename(String(source)).slice(0, 10)
  for (const part of head.slice(1)) {
    const lines = part.split('\n').map((line) => line.trim()).filter(Boolean)
    const heading = clean(lines[0].replace(/^#+\s*/, ''))
    const body = lines.slice(1).find((line) => !line.startsWith('- ') && !line.startsWith('>') && !line.startsWith('```'))
    out.push({
      at: date ? `${date}T00:00:00.000Z` : '',
      kind: 'journal',
      source,
      task: taskId,
      summary: short(body || heading, 160),
      title: heading,
    })
  }
  return out
}

/**
 * 收集过程时间线（纯只读，缺文件就跳过），供摘要与回归共同引用。
 *
 * @param {string} root
 * @param {{ days?: number, limit?: number, now?: number, extra?: object[] }} options
 */
export async function collectTimeline(root, options = {}) {
  const now = Number(options.now) || Date.now()
  const days = Math.max(1, Math.floor(Number(options.days) || 7))
  const limit = Math.max(0, Math.floor(Number(options.limit ?? 100)))
  const since = now - days * 86400000
  const dir = pdshDir(root)
  const events = []

  const state = await readJson(path.join(dir, 'state.json'), null).catch(() => null)
  if (state?.activeTask) {
    events.push({
      at: state.activeTask.startedAt || '',
      kind: 'task',
      source: 'state.json',
      task: state.activeTask.id,
      summary: `开始任务 ${state.activeTask.id}：${short(state.activeTask.goal, 140)}`,
    })
  }
  for (const name of await fs.readdir(path.join(dir, 'tasks')).catch(() => [])) {
    if (!name.endsWith('.md')) continue
    const text = await fs.readFile(path.join(dir, 'tasks', name), 'utf8').catch(() => '')
    const stamp = text.match(/^- (?:创建|createdAt|开始):\s*(.+)$/m)?.[1] || ''
    events.push({ at: short(stamp, 40), kind: 'task', source: `.pdsh/tasks/${name}`, summary: `任务记录 ${name.replace(/\.md$/, '')}` })
  }
  for (const name of await fs.readdir(path.join(dir, 'journal')).catch(() => [])) {
    if (!name.endsWith('.md')) continue
    const text = await fs.readFile(path.join(dir, 'journal', name), 'utf8').catch(() => '')
    const taskId = name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/, '')
    events.push(...journalEvents(text, `.pdsh/journal/${name}`, taskId))
  }
  for (const name of await fs.readdir(path.join(dir, 'issues')).catch(() => [])) {
    if (!name.endsWith('.json')) continue
    const issue = await readJson(path.join(dir, 'issues', name), null).catch(() => null)
    if (!issue?.id) continue
    events.push({
      at: issue.updatedAt || issue.createdAt || '',
      kind: 'issue',
      source: `.pdsh/issues/${name}`,
      summary: `决策卡 ${issue.status || 'open'}：${short(issue.title || issue.question)}`,
    })
  }
  for (const name of await fs.readdir(path.join(dir, 'tickets')).catch(() => [])) {
    if (!name.endsWith('.md')) continue
    const text = await fs.readFile(path.join(dir, 'tickets', name), 'utf8').catch(() => '')
    const status = text.match(/^- 状态:\s*(.+)$/m)?.[1] || 'open'
    const updated = text.match(/^- 更新:\s*(.+)$/m)?.[1] || ''
    const title = text.split('\n').find((line) => line.startsWith('# 工单 '))?.replace(/^# 工单 [^\s]*\s*·\s*/, '') || name
    events.push({ at: short(updated, 40), kind: 'ticket', source: `.pdsh/tickets/${name}`, summary: `工单 ${status}：${short(title, 140)}` })
  }
  // 自动回归的轮次痕迹
  const ledger = await readRegressionLedger(root).catch(() => null)
  if (ledger) {
    events.push({
      at: ledger.updatedAt || '',
      kind: 'regression',
      source: `.pdsh/${REGRESSION_FILE}`,
      summary: `自动回归 ${ledger.status}：第 ${ledger.round} 轮 · ${short(ledger.goal, 120)}`,
    })
  }

  if (Array.isArray(options.extra)) events.push(...options.extra)

  const filtered = events
    .filter((event) => event && typeof event === 'object')
    .filter((event) => inWindow(event.at, since, now))
    .map((event, index) => ({
      at: String(event.at || ''),
      kind: String(event.kind || 'note'),
      source: String(event.source || ''),
      task: event.task ? String(event.task) : '',
      summary: short(event.summary || event.title || '', 220),
      order: index,
    }))
    .sort((a, b) => (a.at || '').localeCompare(b.at || '') || a.order - b.order)

  return limit > 0 ? filtered.slice(-limit) : filtered
}

export function renderTimeline(events) {
  const rows = Array.isArray(events) ? events : []
  if (!rows.length) return '（窗口内没有过程事件）\n'
  return `${rows.map((e) => `- ${e.at || '无时间'} · ${e.kind} · ${e.summary}${e.source ? ` (${e.source})` : ''}`).join('\n')}\n`
}

/** 供摘要用的现状投影。 */
export function regressionSummary(ledger) {
  const l = ledger || {}
  return {
    enabled: l.enabled === true,
    status: l.status || 'open',
    round: Number(l.round) || 0,
    consecutiveGreen: Number(l.consecutiveGreen) || 0,
    noProgress: Number(l.noProgress) || 0,
    goal: l.goal || '',
    criteria: l.criteria || satisfactionCriteria(),
    hasIssue: Boolean(l.issue),
  }
}
