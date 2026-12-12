/**
 * 会议室：一个议题 → 多角色发言 → 决议 → 行动项。
 *
 * 第一期只做「会」：把一场会开起来、把发言记下来、把分歧收敛成决议与行动项。
 * 第二期做「企业」：行动项转成工单，在角色之间流转。
 *
 * 混合参与者（成本与真实性各取一半）：架构与风险每个人都吃饱上下文、值得一次
 * 独立模型调用，标成 subagent 由主线真派；产品/开发/测试由主线自己分饰，省掉调用
 * 但不省角度。分派方式写在 brief 里，主线照着做即可。
 *
 * 一切落在 `.pdsh/meetings/<日期>-<slug>.md`：可读、可 git、可被记忆蒸馏。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { exists, nowIso, pdshDir, slug, writeText } from './core.js'

export const MEETING_DIR = 'meetings'

/** 角色台账：mode=subagent 表示由主线真派子智能体，self 表示由主线分饰。 */
export const ROLE_LIBRARY = Object.freeze({
  host: { label: '主持人', mode: 'self', mandate: '决定议程、收敛分歧、写出决议与行动项；不替别人表态。' },
  product: { label: '产品', mode: 'self', mandate: '把议题落到用户价值与验收口径：要什么、不要什么、怎么算做成。' },
  architect: { label: '架构', mode: 'subagent', mandate: '给出方案与边界：模块、数据流、契约、取舍与不可逆点。' },
  risk: { label: '风险', mode: 'subagent', mandate: '只找会出错的地方：假设、失败路径、成本与回滚；反对要具体到可验证。' },
  dev: { label: '开发', mode: 'self', mandate: '给出可执行的实现路径与工作量，指出卡点。' },
  test: { label: '测试', mode: 'self', mandate: '给出可判定的验证方式与负控，拒绝幸存的假绿。' },
})

export const DEFAULT_ROSTER = Object.freeze(['product', 'architect', 'risk', 'dev'])

export const meetingsDir = (root) => path.join(pdshDir(root), MEETING_DIR)
export const meetingPath = (root, id) => path.join(meetingsDir(root), `${id}.md`)

/** 会议 id：日期 + 议题 slug，同一天同一议题是同一场会。 */
export function meetingId(topic, at = nowIso()) {
  const day = String(at).slice(0, 10)
  const name = slug(topic, 32) || 'meeting'
  return `${day}-${name}`
}

/** 参与者名单：认识的角色用台账，不认识的角色按自演且不拦。 */
export function normalizeRoster(roles) {
  const list = Array.isArray(roles) && roles.length ? roles : DEFAULT_ROSTER
  const seen = new Set()
  const out = []
  for (const entry of list) {
    const raw = typeof entry === 'string' ? entry : entry && entry.role
    const id = String(raw ?? '').trim().toLowerCase()
    if (!id || seen.has(id)) continue
    const known = ROLE_LIBRARY[id]
    const extra = typeof entry === 'object' && entry ? entry : {}
    seen.add(id)
    out.push({
      role: id,
      label: String(extra.label ?? known?.label ?? id),
      mode: extra.mode === 'subagent' || extra.mode === 'self' ? extra.mode : known?.mode ?? 'self',
      mandate: String(extra.mandate ?? known?.mandate ?? '给出你这个角度的结论与理由。'),
    })
  }
  return out
}

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

/** 会议文件：人可读、机可解（parseMeeting 能一字不差地读回来）。 */
export function renderMeeting(meeting) {
  const m = meeting ?? {}
  const roster = Array.isArray(m.roster) ? m.roster : []
  const statements = Array.isArray(m.statements) ? m.statements : []
  const decisions = Array.isArray(m.decisions) ? m.decisions : []
  const actions = Array.isArray(m.actions) ? m.actions : []
  const lines = [
    `# 会议 · ${m.topic || '（未填议题）'}`,
    '',
    `- id: ${m.id || ''}`,
    `- 状态: ${m.status || 'open'}`,
    `- 议题: ${m.topic || ''}`,
    `- 议程: ${m.agenda || '（未填）'}`,
    `- 开启: ${m.openedAt || ''}`,
  ]
  if (m.closedAt) lines.push(`- 结束: ${m.closedAt}`)
  // 标题与元信息之间、元信息与小节之间都要留空行：markdown 渲染靠它分块。
  lines.push(
    `- 参与者: ${roster.map((r) => `${r.role}(${r.label}·${r.mode === 'subagent' ? '子智能体' : '自演'})`).join(' ')}`,
    '',
    '## 发言',
    '',
  )
  if (!statements.length) lines.push('（还没有发言）', '')
  for (const statement of statements) {
    lines.push(`### [${statement.role}] ${statement.label || statement.role} · ${statement.at || ''}`, '', clean(statement.text), '')
  }
  lines.push('## 决议', '')
  if (!decisions.length) lines.push('（未收敛）')
  for (const decision of decisions) lines.push(`- ${clean(decision)}`)
  lines.push('', '## 行动项', '')
  if (!actions.length) lines.push('（无）')
  for (const action of actions) {
    const priority = action.priority ? ` · ${action.priority}` : ''
    lines.push(`- [${action.done ? 'x' : ' '}] ${clean(action.owner || '（无主）')} · ${clean(action.text)}${priority}`)
  }
  if (m.summary) lines.push('', '## 结论', '', clean(m.summary))
  return `${lines.join('\n')}\n`
}

/** renderMeeting 的逆运算：读回来的结构和写进去的一致。 */
export function parseMeeting(text) {
  const source = String(text ?? '')
  const title = source.split('\n').find((line) => line.startsWith('# 会议 · ')) || ''
  const topic = title.replace('# 会议 · ', '').trim()
  const meta = {}
  for (const match of source.matchAll(/^- ([A-Za-z\u4e00-\u9fa5]+): (.*)$/gm)) meta[match[1]] = match[2]
  const blocks = {}
  for (const part of source.split(/^## /m).slice(1)) {
    const breakAt = part.indexOf('\n')
    const name = (breakAt >= 0 ? part.slice(0, breakAt) : part).trim()
    blocks[name] = breakAt >= 0 ? part.slice(breakAt + 1) : ''
  }
  const statements = []
  for (const chunk of (blocks['发言'] ?? '').split(/^### /m).slice(1)) {
    const breakAt = chunk.indexOf('\n')
    const header = (breakAt >= 0 ? chunk.slice(0, breakAt) : chunk).trim()
    const body = (breakAt >= 0 ? chunk.slice(breakAt + 1) : '').trim()
    const match = header.match(/^\[([^\]]+)\] (.*?) · (.*)$/)
    if (match) statements.push({ role: match[1].trim(), label: match[2].trim(), at: match[3].trim(), text: body })
    else statements.push({ role: header, label: header, at: '', text: body })
  }
  const decisions = (blocks['决议'] ?? '')
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => clean(line.slice(2)))
    .filter((line) => line && !line.startsWith('（'))
  const actions = (blocks['行动项'] ?? '')
    .split('\n')
    .filter((line) => /^- \[[ x]\] /.test(line))
    .map((line) => {
      const done = line.startsWith('- [x]')
      const rest = line.slice(6).trim()
      const parts = rest.split(' · ')
      const owner = clean(parts.shift() ?? '')
      const priority = parts.length > 1 ? clean(parts.pop() ?? '') : ''
      const item = clean(parts.join(' · '))
      return { owner: owner === '（无主）' ? '' : owner, text: item, priority, done }
    })
  const roster = (meta['参与者'] ?? '')
    .split(' ')
    .filter(Boolean)
    .map((token) => {
      const match = token.match(/^([^()]+)\((.+?)·(.+?)\)$/)
      if (!match) return { role: token, label: token, mode: 'self', mandate: '' }
      return { role: match[1].trim(), label: match[2].trim(), mode: match[3] === '子智能体' ? 'subagent' : 'self', mandate: '' }
    })
  return {
    id: meta['id'] ?? '',
    topic,
    agenda: meta['议程'] ?? '',
    status: meta['状态'] ?? 'open',
    openedAt: meta['开启'] ?? '',
    closedAt: meta['结束'] ?? '',
    roster,
    statements,
    decisions,
    actions,
    summary: (blocks['结论'] ?? '').trim(),
  }
}

/** 谁还没发言：主持人据此知道该派谁、该等谁。 */
export function nextSpeakers(meeting) {
  const spoken = new Set((meeting?.statements ?? []).map((statement) => statement.role))
  const pending = (meeting?.roster ?? []).filter((role) => !spoken.has(role.role))
  return { pending: pending.map((role) => role.role), complete: pending.length === 0 }
}

/** 每位参与者的发言提示词 + 派发方式（混合模式的实际产物）。 */
export function meetingBrief(meeting, root) {
  const m = meeting ?? {}
  return (Array.isArray(m.roster) ? m.roster : []).map((role, index) => {
    const prompt = [
      `你是这场会议里的「${role.label}」（${role.role}）。议题：${m.topic || '（未填）'}`,
      m.agenda ? `议程：${m.agenda}` : '',
      `项目根目录：${root}`,
      `你的职责：${role.mandate}`,
      '硬约束：',
      '- 只就这个议题发言，不复述别人说过的话；反对要给可验证的理由。',
      '- 结论先行，再给理由与风险；不超过 200 字。',
      '- 不要改代码、不要派发别的智能体：你的产出就是一段发言。',
      role.mode === 'subagent'
        ? `派发：用 subagent 把这一段当作它的完整任务（第 ${index + 1} 位参与者），拿到发言后调 pdsh_meeting {action:'speak', role:'${role.role}', text:<发言>}。`
        : `派发：这位参与者由你自己扮演，不为它单独调模型；写好发言后同样调 pdsh_meeting {action:'speak', role:'${role.role}', text:<发言>}。`,
    ].filter(Boolean)
    return { role: role.role, label: role.label, mode: role.mode, prompt: prompt.join('\n') }
  })
}

/** 收敛：决议去重、行动项补齐结构；没有决议就不算开会成功。 */
export function convergeMeeting({ summary, decisions, actions } = {}) {
  const decisionList = (Array.isArray(decisions) ? decisions : decisions ? [decisions] : []).map(clean).filter(Boolean)
  const seen = new Set()
  const deduped = decisionList.filter((decision) => {
    const key = decision.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const actionList = (Array.isArray(actions) ? actions : [])
    .map((action) =>
      typeof action === 'string'
        ? { owner: '', text: clean(action), priority: '', done: false }
        : { owner: clean(action?.owner), text: clean(action?.text), priority: clean(action?.priority), done: action?.done === true },
    )
    .filter((action) => action.text)
  const warnings = actionList.filter((action) => !action.owner).length
    ? ['some action items have no owner, so they cannot become work orders']
    : []
  return {
    ok: deduped.length > 0,
    reason: deduped.length ? null : 'a closing meeting needs at least one decision',
    summary: clean(summary),
    decisions: deduped,
    actions: actionList,
    warnings,
  }
}

// ------------------------------------------------------------------ 落盘

export async function openMeeting(root, { topic, agenda = '', roles, at = nowIso() } = {}) {
  const cleanTopic = clean(topic)
  if (!cleanTopic) return { ok: false, reason: 'a meeting needs a topic' }
  const id = meetingId(cleanTopic, at)
  const meeting = {
    id,
    topic: cleanTopic,
    agenda: clean(agenda),
    status: 'open',
    openedAt: at,
    roster: normalizeRoster(roles),
    statements: [],
    decisions: [],
    actions: [],
    summary: '',
  }
  const file = meetingPath(root, id)
  await fs.mkdir(meetingsDir(root), { recursive: true })
  await writeText(file, renderMeeting(meeting))
  return { ok: true, meeting, file }
}

export async function readMeeting(root, id) {
  const file = meetingPath(root, String(id ?? ''))
  if (!(await exists(file))) return null
  const text = await fs.readFile(file, 'utf8').catch(() => null)
  if (text === null) return null
  return parseMeeting(text)
}

export async function listMeetings(root) {
  const dir = meetingsDir(root)
  if (!(await exists(dir))) return []
  const names = await fs.readdir(dir).catch(() => [])
  const out = []
  for (const name of names.filter((entry) => entry.endsWith('.md')).sort().reverse()) {
    const meeting = await readMeeting(root, name.replace(/\.md$/, ''))
    if (!meeting) continue
    out.push({
      id: meeting.id || name.replace(/\.md$/, ''),
      topic: meeting.topic,
      status: meeting.status,
      statements: meeting.statements.length,
      decisions: meeting.decisions.length,
      actions: meeting.actions.length,
      openedAt: meeting.openedAt,
    })
  }
  return out
}

export async function recordStatement(root, id, { role, text, at = nowIso() } = {}) {
  const meeting = await readMeeting(root, id)
  if (!meeting) return { ok: false, reason: `no meeting ${id}` }
  if (meeting.status === 'closed') return { ok: false, reason: `meeting ${id} is already closed` }
  const key = String(role ?? '').trim().toLowerCase()
  const seat = meeting.roster.find((entry) => entry.role === key)
  if (!seat) return { ok: false, reason: `role ${key} is not in this meeting: ${meeting.roster.map((entry) => entry.role).join(', ')}` }
  const body = String(text ?? '').trim()
  if (!body) return { ok: false, reason: 'an empty statement is not a statement' }
  meeting.statements.push({ role: key, label: seat.label, at, text: body })
  await writeText(meetingPath(root, id), renderMeeting(meeting))
  return { ok: true, meeting, ...nextSpeakers(meeting) }
}

export async function closeMeeting(root, id, payload = {}) {
  const meeting = await readMeeting(root, id)
  if (!meeting) return { ok: false, reason: `no meeting ${id}` }
  const converged = convergeMeeting(payload)
  if (!converged.ok) return { ok: false, reason: converged.reason, warnings: converged.warnings }
  meeting.summary = converged.summary
  meeting.decisions = converged.decisions
  meeting.actions = converged.actions
  meeting.status = 'closed'
  meeting.closedAt = payload.at ?? nowIso()
  await writeText(meetingPath(root, id), renderMeeting(meeting))
  return { ok: true, meeting, warnings: converged.warnings }
}
