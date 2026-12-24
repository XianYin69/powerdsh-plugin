/**
 * 项目摘要（digest）：把分散在各本台账里的现状合成一页可读的简报。
 *
 * 数据源全部本地、只读：
 *   · 成本与省流：~/.dsh/powerdsh/cost.json（summarizeCost）
 *   · 省调用统计：~/.dsh/powerdsh/stats.json（summarizeStats）
 *   · 工单板：.pdsh/tickets/*.md（listTickets + ticketBoard）
 *   · 记忆索引：.pdsh/index/nodes/*.json（loadIndex），以及用量/冲突/漂移
 *   · 过程时间线：collectTimeline（journal/tasks/issues/tickets/reflect/quality）
 *
 * 一个源坏了不能让整页摘要挂掉：每段独立 try，失败记进 sources[].error。
 * 默认不写盘、不发消息；`saveReport` 只把渲染后的 Markdown 存成快照文件。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  MEMORY_BRANCH,
  exists,
  loadConfig,
  loadState,
  nowIso,
  pdshDir,
  readJson,
  revParse,
  writeText,
} from './core.js'
import { readCostLedger, summarizeCost } from './cost.js'
import { readStats, summarizeStats } from './stats.js'
import { listTickets, ticketBoard } from './tickets.js'
import { loadIndex, loadUsage } from './memory.js'
import { blindSpots } from './consolidate.js'
import { collectTimeline } from './regression.js'

/** 摘要默认覆盖的天数，以及时间线默认条数。 */
export const DEFAULT_WINDOW_DAYS = 7
export const DEFAULT_TIMELINE_LIMIT = 20
/** 摘要快照存放目录（项目内 .pdsh/digests）。 */
export const DIGEST_DIR = 'digests'

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
const num = (value) => Number(value) || 0

/** 把一段计算包成「坏了也只坏这一段」的 source 记录。 */
async function section(id, title, fn) {
  const started = Date.now()
  try {
    const data = await fn()
    return {
      id,
      title,
      ok: true,
      durationMs: Date.now() - started,
      data,
    }
  } catch (error) {
    return {
      id,
      title,
      ok: false,
      durationMs: Date.now() - started,
      error: String(error?.message ?? error),
      data: null,
    }
  }
}

/**
 * 某一段失败时的零值外壳：断源只断这一段，下游（渲染 / 消费方）读到的仍是完整形状，
 * 不会因为少了 `today` 之类中间层就整页炸掉。
 */
export function emptySectionData(id) {
  switch (id) {
    case 'project':
      return { activeTask: null, taskSeq: 0, memoryBranch: null, qualityCommand: '', autoContinue: true }
    case 'cost':
      return {
        today: { inTokens: 0, outTokens: 0, cachedTokens: 0, savedYuan: 0, calls: 0 },
        week: { inTokens: 0, outTokens: 0, cachedTokens: 0, savedTokens: 0, savedYuan: 0, codeSavedTokens: 0, calls: 0 },
        cacheHitRate: null,
        peak: false,
        label: '',
        nextSwitch: null,
      }
    case 'stats':
      return { today: null, days: 0, modelCallsSaved: 0, mechanicalShare: null, deliveryRate: null, delivered: 0, queued: 0 }
    case 'tickets':
      return { total: 0, byStatus: {}, active: [], openCount: 0 }
    case 'memory':
      return { nodes: 0, active: 0, stale: 0, superseded: 0, conflict: 0, hits: 0, blindSpots: [], recentTags: [] }
    case 'timeline':
      return { events: [], count: 0 }
    default:
      return {}
  }
}

/** 成本段：今天 / 近 7 天 token、省钱、缓存命中率与档位。 */
export async function costSection(root, { now = Date.now(), config = {} } = {}) {
  const ledger = await readCostLedger()
  const summary = summarizeCost(ledger, now, config)
  const week = summary.week || {}
  const recent = summary.recent || {}
  return {
    today: {
      inTokens: num((summary.today || {}).inTokens),
      outTokens: num(summary.today?.outTokens),
      cachedTokens: num(summary.today?.cachedTokens),
      savedYuan: Number((num(summary.today?.savedYuan)).toFixed(4)),
      calls: num(summary.today?.peakCalls) + num(summary.today?.valleyCalls),
    },
    week: {
      inTokens: num(week.inTokens),
      outTokens: num(week.outTokens),
      cachedTokens: num(week.cachedTokens),
      savedTokens: num(week.savedTokens),
      savedYuan: Number((num(week.savedYuan)).toFixed(4)),
      codeSavedTokens: num(week.codeSavedTokens),
      calls: num(week.peakCalls) + num(week.valleyCalls),
    },
    cacheHitRate: recent.cacheHitRate,
    peak: Boolean(summary.peak),
    label: summary.label,
    nextSwitch: summary.nextSwitch,
  }
}

/** 省调用统计段：机械产出占比、续推投递率、模型调用省了多少。 */
export async function statsSection(root, { now = Date.now() } = {}) {
  const store = await readStats()
  const summary = summarizeStats(store, now)
  const derived = summary.derived || {}
  return {
    today: summary.today,
    days: summary.days?.length ?? 0,
    modelCallsSaved: num(derived.modelCallsSaved),
    mechanicalShare: derived.mechanicalShare ?? null,
    deliveryRate: derived.deliveryRate ?? null,
    delivered: num(derived.delivered),
    queued: num(derived.queued),
  }
}

/** 工单段：按状态计数 + 活跃工单清单（done 只留计数）。 */
export async function ticketSection(root) {
  const tickets = await listTickets(root)
  const board = ticketBoard(tickets)
  const byStatus = Object.fromEntries(board.map((col) => [col.status, col.tickets.length]))
  const active = tickets
    .filter((ticket) => ticket.status !== 'done')
    .slice(0, 30)
    .map((ticket) => ({
      id: ticket.id,
      title: ticket.title,
      status: ticket.status,
      owner: ticket.owner,
      priority: ticket.priority,
    }))
  return { total: tickets.length, byStatus, active, openCount: tickets.length - (byStatus.done || 0) }
}

/** 记忆段：节点数、现行/过时/矛盾、盲区与用量。 */
export async function memorySection(root, { index = null, now = Date.now() } = {}) {
  const entries = Array.isArray(index) ? index : await loadIndex(root)
  const usage = await loadUsage(root)
  const spots = blindSpots(entries, { now })
  return {
    nodes: entries.length,
    active: entries.filter((entry) => !entry.superseded && !entry.stale && !(entry.conflict?.length)).length,
    stale: entries.filter((entry) => Boolean(entry.stale)).length,
    superseded: entries.filter((entry) => Boolean(entry.superseded)).length,
    conflict: entries.filter((entry) => Array.isArray(entry.conflict) && entry.conflict.length).length,
    hits: Array.isArray(usage?.hits) ? usage.hits.length : 0,
    blindSpots: Array.isArray(spots) ? spots : [],
    recentTags: topTags(entries, 5),
  }
}

function topTags(entries, limit) {
  const counts = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry.superseded || entry.stale) continue
    for (const tag of entry.tags ?? []) {
      const key = clean(tag)
      if (key) counts.set(key, (counts.get(key) || 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([tag, count]) => ({ tag, count }))
}

/** 项目状态段：活动任务、记忆分支、配置里的自检命令。 */
export async function projectSection(root, { config = null } = {}) {
  const cfg = config ?? (await loadConfig(root))
  const state = await loadState(root)
  const memoryTip = await revParse(root, `refs/heads/${MEMORY_BRANCH}`)
  return {
    activeTask: state.activeTask
      ? { id: state.activeTask.id, goal: clean(state.activeTask.goal), startedAt: state.activeTask.startedAt }
      : null,
    taskSeq: num(state.taskSeq),
    memoryBranch: memoryTip ? MEMORY_BRANCH : null,
    qualityCommand: clean(cfg.qualityCommand),
    autoContinue: cfg.autoContinue !== false,
  }
}

/** 定时摘要落点：`<项目>/.pdsh/digests/YYYY-MM-DD.md`，同一天覆盖不堆积。 */
export function digestPath(root, at = new Date()) {
  const day = new Date(at).toISOString().slice(0, 10)
  return path.join(pdshDir(root), DIGEST_DIR, `${day}.md`)
}

/**
 * 合成一页项目摘要。纯只读；`ers` 可注入以简化单测。
 *
 * @param {string} root 项目根
 * @param {{ now?: number, days?: number, timelineLimit?: number, config?: object, sources?: object }} options
 */
export async function buildDigest(root, options = {}) {
  const now = Number(options.now) || Date.now()
  const days = Math.max(1, Math.floor(Number(options.days) || DEFAULT_WINDOW_DAYS))
  const timelineLimit = Math.max(0, Math.floor(Number(options.timelineLimit ?? DEFAULT_TIMELINE_LIMIT)))
  const config = options.config ?? (await loadConfig(root).catch(() => ({})))
  const injected = options.sources && typeof options.sources === 'object' ? options.sources : {}

  const collect = (id, title, fallback) =>
    typeof injected[id] === 'function' ? section(id, title, injected[id]) : section(id, title, fallback)

  const sources = [
    await collect('project', '项目状态', () => projectSection(root, { config })),
    await collect('cost', '成本与省流', () => costSection(root, { now, config })),
    await collect('stats', '省调用统计', () => statsSection(root, { now })),
    await collect('tickets', '工单', () => ticketSection(root)),
    await collect('memory', '记忆与盲区', () => memorySection(root, { now })),
    await collect('timeline', '过程时间线', () =>
      collectTimeline(root, { days, limit: timelineLimit, now }).then((timeline) => ({
        events: timeline,
        count: timeline.length,
      })),
    ),
  ]

  // 失败的段换成零值外壳：错误进 sources[].error 与数据缺口，但形状不缺。
  const shaped = sources.map((src) => (src.data ? src : { ...src, data: emptySectionData(src.id) }))
  const byId = Object.fromEntries(shaped.map((src) => [src.id, src]))
  const project = byId.project.data || {}
  const cost = byId.cost.data || {}
  const stats = byId.stats.data || {}
  const tickets = byId.tickets.data || {}
  const memory = byId.memory.data || {}
  const timeline = byId.timeline.data?.events || []

  const digest = {
    ok: sources.every((src) => src.ok),
    generatedAt: new Date(now).toISOString(),
    root: path.resolve(root),
    window: { days, since: new Date(now - days * 86400000).toISOString() },
    project,
    cost,
    stats,
    tickets,
    memory,
    timeline,
    sources: sources.map(({ id, title, ok, durationMs, error }) => ({ id, title, ok, durationMs, ...(error ? { error } : {}) })),
    markdown: '',
  }
  digest.markdown = renderDigest(digest)
  return digest
}

/** 把摘要渲染成给人看的一页 Markdown（和 JSON 同一次产出，不另算数据）。 */
export function renderDigest(digest) {
  const d = digest || {}
  const project = d.project || {}
  const cost = d.cost || {}
  const stats = d.stats || {}
  const tickets = d.tickets || {}
  const memory = d.memory || {}
  const timeline = Array.isArray(d.timeline) ? d.timeline : []
  const lines = [
    `# 项目摘要 · ${String(d.generatedAt ?? '').slice(0, 10)}`,
    '',
    `- 覆盖：近 ${d.window?.days ?? DEFAULT_WINDOW_DAYS} 天（自 ${String(d.window?.since ?? '').slice(0, 10)}）`,
    `- 活动任务：${project.activeTask ? `${project.activeTask.id} ${project.activeTask.goal}` : '无'}`,
    '',
    '## 成本与省流',
    `- 今天：输入 ${num(cost.today?.inTokens)} / 输出 ${num(cost.today?.outTokens)} / 命中 ${num(cost.today?.cachedTokens)} tokens，省 ¥${num(cost.today?.savedYuan)}`,
    `- 近 ${d.window?.days ?? DEFAULT_WINDOW_DAYS} 天：输入 ${num(cost.week?.inTokens)} / 输出 ${num(cost.week?.outTokens)}，省 ${num(cost.week?.savedTokens)} tokens（¥${num(cost.week?.savedYuan)}），代码省 ${num(cost.week?.codeSavedTokens)} tokens`,
    `- 缓存命中率：${cost.cacheHitRate === null || cost.cacheHitRate === undefined ? '—' : (cost.cacheHitRate * 100).toFixed(1) + '%'}；档位：${cost.label || '—'}${cost.peak ? '（高峰）' : ''}`,
    '',
    '## 省调用统计',
    `- 机械省调用 ${num(stats.modelCallsSaved)} 次；机械产出占比 ${stats.mechanicalShare === null || stats.mechanicalShare === undefined ? '—' : (stats.mechanicalShare * 100).toFixed(1) + '%'}`,
    `- 续推投递 ${num(stats.delivered)}/${num(stats.queued)}${stats.deliveryRate === null || stats.deliveryRate === undefined ? '' : `（${(stats.deliveryRate * 100).toFixed(1)}%）`}`,
    '',
    '## 工单',
    `- 共 ${num(tickets.total)} 张，未完成 ${num(tickets.openCount)} 张：${Object.entries(tickets.byStatus || {}).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'}`,
  ]
  const active = Array.isArray(tickets.active) ? tickets.active : []
  if (active.length) {
    lines.push('', ...active.slice(0, 10).map((t) => `- ${t.id} [${t.status}/${t.owner || '无主'}] ${t.title}`))
  }
  lines.push(
    '',
    '## 记忆与盲区',
    `- 节点 ${num(memory.nodes)} 条（现行 ${num(memory.active)} · 过时 ${num(memory.stale)} · 已取代 ${num(memory.superseded)} · 矛盾 ${num(memory.conflict)}）`,
    `- 常见标签：${(memory.recentTags || []).map((t) => `${t.tag}(${t.count})`).join('、') || '—'}`,
    `- 盲区：${(memory.blindSpots || []).length ? (memory.blindSpots || []).map((s) => (typeof s === 'string' ? s : s.text || s.title || JSON.stringify(s))).join('；') : '无'}`,
    '',
    `## 过程时间线（最近 ${timeline.length} 条）`,
  )
  if (!timeline.length) lines.push('- （窗口内没有事件）')
  for (const event of timeline) {
    lines.push(`- ${event.at || ''} · ${event.kind || ''} · ${event.summary || ''}`)
  }
  const bad = (d.sources || []).filter((s) => !s.ok)
  if (bad.length) {
    lines.push('', '## 数据缺口', ...bad.map((s) => `- ${s.title}：${s.error || '未知错误'}`))
  }
  return `${lines.join('\n')}\n`
}

/** 把一份摘要落盘为当天快照（不自动发消息、不改任务状态）。 */
export async function saveDigest(root, digest, { at = new Date() } = {}) {
  const file = digestPath(root, at)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await writeText(file, digest?.markdown || renderDigest(digest))
  return file
}

/** 定时摘要的到期判定：距上次落盘至少 intervalMs 才再生成一次。 */
export function shouldRunScheduledDigest(lastAt, now = Date.now(), intervalMs = 24 * 3600 * 1000) {
  const last = Number(lastAt)
  const interval = Number(intervalMs)
  if (!Number.isFinite(interval) || interval <= 0) return false
  if (!Number.isFinite(last) || last <= 0) return true
  return now - last >= interval
}

/** 定时摘要状态文件（项目内 .pdsh/digest-state.json）。 */
export const digestStatePath = (root) => path.join(pdshDir(root), 'digest-state.json')

export async function readDigestState(root) {
  return readJson(digestStatePath(root), { lastAt: 0, lastFile: '' }) || { lastAt: 0, lastFile: '' }
}

/**
 * 定时摘要入口：到期才生成并落盘；未到期返回 skipped，不产生文件。
 * 调用方（宿主定时器）决定何时调它；这里没有后台循环。
 */
export async function runScheduledDigest(root, options = {}) {
  const now = Number(options.now) || Date.now()
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : 24 * 3600 * 1000
  const state = await readDigestState(root)
  if (options.force !== true && !shouldRunScheduledDigest(state.lastAt, now, intervalMs)) {
    return { ok: true, skipped: true, reason: 'within-interval', lastAt: state.lastAt, lastFile: state.lastFile }
  }
  const digest = await buildDigest(root, { ...options, now })
  const file = await saveDigest(root, digest, { at: new Date(now) })
  const next = { lastAt: now, lastFile: path.relative(root, file), generatedAt: digest.generatedAt, ok: digest.ok }
  await fs.mkdir(path.dirname(digestStatePath(root)), { recursive: true })
  await writeText(digestStatePath(root), `${JSON.stringify(next, null, 2)}\n`)
  return { ok: true, skipped: false, digest, file, state: next }
}

export function digestSummary(digest) {
  const d = digest || {}
  return {
    generatedAt: d.generatedAt,
    ok: d.ok,
    nodes: num(d.memory?.nodes),
    openTickets: num(d.tickets?.openCount),
    events: Array.isArray(d.timeline) ? d.timeline.length : 0,
    savedYuan: num(d.cost?.week?.savedYuan),
    failedSources: (d.sources || []).filter((s) => !s.ok).map((s) => s.id),
  }
}

export const digestExists = (root, at = new Date()) => exists(digestPath(root, at))
