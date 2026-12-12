/**
 * 企业（第二期）：会议室产出的行动项变成工单，在角色之间流转。
 *
 * 一期只管「会」：会议室把分歧收敛成决议与行动项（owner / text / priority）。
 * 二期把行动项变成可追踪的工单：有 id、有负责人、有状态，状态之间的迁移被一张
 * 显式的表挡住——不允许从 open 直接跳到 done，也不允许 done 再复活。
 *
 * 工单落在 `.pdsh/tickets/<id>.md`：和会议记录一样，人可读、机可解、可 git、可蒸馏。
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { exists, nowIso, pdshDir, writeText } from './core.js'
import { meetingPath, readMeeting, renderMeeting } from './meeting.js'

export const TICKET_DIR = 'tickets'

/** 状态机只有这五态；deleted 不是状态，是删文件。 */
export const TICKET_STATUSES = Object.freeze(['open', 'doing', 'review', 'done', 'blocked'])

/**
 * 允许的迁移。写死在这里，而不是让调用方随口改：
 *   · open → doing（认领）或 blocked（卡住）；
 *   · doing → review（提审）或 blocked；
 *   · review → done（验收通过）或 doing（打回）；
 *   · blocked → doing（解开）或 open（退回收件箱）；
 *   · done 是终点：不改、不重开，要做事就开新工单。
 */
export const TICKET_TRANSITIONS = Object.freeze({
  open: Object.freeze(['doing', 'blocked']),
  doing: Object.freeze(['review', 'blocked']),
  review: Object.freeze(['done', 'doing', 'blocked']),
  blocked: Object.freeze(['doing', 'open']),
  done: Object.freeze([]),
})

export const ticketsDir = (root) => path.join(pdshDir(root), TICKET_DIR)
export const ticketPath = (root, id) => path.join(ticketsDir(root), `${id}.md`)

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

/** 工单 id 是 T-<序号>，序号在项目里单调递增，永不复用。 */
export function nextTicketSeq(existing) {
  let max = 0
  for (const entry of Array.isArray(existing) ? existing : []) {
    const id = String((entry && entry.id) || entry || '')
    const match = id.match(/^T-(\d+)$/)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return max + 1
}

export function ticketIdOf(seq) {
  const number = Number(seq)
  return `T-${Number.isFinite(number) && number > 0 ? Math.floor(number) : 1}`
}

/** 状态迁移是否合法：不合法时给出可执行的下一步，而不是只说「不行」。 */
export function canTransition(from, to) {
  const current = String(from ?? '')
  const target = String(to ?? '')
  if (!TICKET_STATUSES.includes(target)) return { ok: false, reason: `unknown status ${target}; one of ${TICKET_STATUSES.join('/')}` }
  if (current === target) return { ok: true, noop: true, reason: '' }
  const allowed = TICKET_TRANSITIONS[current] || []
  if (allowed.includes(target)) return { ok: true, reason: '' }
  return { ok: false, reason: `${current} → ${target} is not allowed; from ${current} you can go to ${allowed.length ? allowed.join('/') : 'nowhere (done is final)'}` }
}

/** 一条行动项变成工单：来源会议写进正文，方便回查为什么会有这张单。 */
export function ticketFromAction(action, { meetingId = '', seq = 1, at = nowIso() } = {}) {
  const source = action && typeof action === 'object' ? action : { text: String(action ?? '') }
  const owner = clean(source.owner)
  return {
    id: ticketIdOf(seq),
    title: clean(source.text) || '（未填内容）',
    owner,
    status: 'open',
    priority: clean(source.priority) || 'P2',
    source: clean(meetingId),
    createdAt: at,
    updatedAt: at,
    notes: [],
  }
}

export function renderTicket(ticket) {
  const t = ticket || {}
  const notes = Array.isArray(t.notes) ? t.notes : []
  const lines = [
    `# 工单 ${t.id || 'T-?'} · ${t.title || '（未填内容）'}`,
    '',
    `- id: ${t.id || ''}`,
    `- 状态: ${t.status || 'open'}`,
    `- 负责人: ${t.owner || '（无主）'}`,
    `- 优先级: ${t.priority || 'P2'}`,
    `- 来源: ${t.source || '（无）'}`,
    `- 创建: ${t.createdAt || ''}`,
    `- 更新: ${t.updatedAt || ''}`,
    '',
    '## 备注',
    '',
  ]
  if (!notes.length) lines.push('（无）')
  for (const note of notes) lines.push(`- ${clean(note.at ? `${note.at} · ${note.text}` : note.text)}`)
  return `${lines.join('\n')}\n`
}

export function parseTicket(text) {
  const source = String(text ?? '')
  const title = source.split('\n').find((line) => line.startsWith('# 工单 ')) || ''
  const head = title.replace('# 工单 ', '').trim()
  const breakAt = head.indexOf(' · ')
  const meta = {}
  for (const match of source.matchAll(/^- ([A-Za-z\u4e00-\u9fa5]+): (.*)$/gm)) meta[match[1]] = match[2]
  const notes = []
  const noteBlock = source.split(/^## 备注$/m)[1] || ''
  for (const line of noteBlock.split('\n')) {
    if (!line.startsWith('- ')) continue
    const text = clean(line.slice(2))
    if (!text || text === '（无）') continue
    const stamp = text.match(/^([0-9T:.\-]+Z) · (.*)$/)
    notes.push(stamp ? { at: stamp[1], text: clean(stamp[2]) } : { at: '', text })
  }
  return {
    id: meta['id'] || '',
    title: breakAt >= 0 ? head.slice(breakAt + 3).trim() : head,
    status: meta['状态'] || 'open',
    owner: meta['负责人'] && meta['负责人'] !== '（无主）' ? meta['负责人'] : '',
    priority: meta['优先级'] || 'P2',
    source: meta['来源'] && meta['来源'] !== '（无）' ? meta['来源'] : '',
    createdAt: meta['创建'] || '',
    updatedAt: meta['更新'] || '',
    notes,
  }
}

/**
 * 工单完成 → 回写会议里那条行动项的勾选状态。
 *
 * 不做这一步，两张表就各说各话：工单板上一排 done，会议记录里还是 `[ ]`。匹配靠
 * 「来源会议 + 行动项文本」——文本是人写的，改过就对不上，所以对不上时只回报「没有
 * 匹配行动项」，不猜、不模糊匹配（猜错会把别人的行动项打勾）。
 */
export function markMeetingActionDone(meeting, ticket) {
  const m = meeting || {}
  const actions = Array.isArray(m.actions) ? m.actions : []
  const title = clean(ticket && ticket.title)
  const source = clean(ticket && ticket.source)
  if (!title) return { changed: false, meeting: m, reason: 'ticket has no title' }
  if (!source) return { changed: false, meeting: m, reason: 'ticket came from no meeting' }
  if (m.id && source !== m.id) return { changed: false, meeting: m, reason: 'ticket came from another meeting' }
  let changed = false
  const next = actions.map((action) => {
    if (changed || !action || action.done) return action
    if (clean(action.text) !== title) return action
    changed = true
    return { ...action, done: true, doneAt: clean(ticket.updatedAt) || nowIso() }
  })
  return { changed, meeting: changed ? { ...m, actions: next } : m, reason: changed ? null : 'no matching action item' }
}

/** 看板列：状态 → 工单，空列也留着，免得「看不到就等于没有」。 */
export function ticketBoard(tickets) {
  const list = Array.isArray(tickets) ? tickets : []
  return TICKET_STATUSES.map((status) => ({
    status,
    tickets: list.filter((ticket) => (ticket.status || 'open') === status),
  }))
}

// ------------------------------------------------------------------ 落盘

export async function listTickets(root) {
  const dir = ticketsDir(root)
  if (!(await exists(dir))) return []
  const names = await fs.readdir(dir).catch(() => [])
  const out = []
  for (const name of names.filter((entry) => entry.endsWith('.md'))) {
    const ticket = await readTicket(root, name.replace(/\.md$/, ''))
    if (ticket) out.push(ticket)
  }
  return out.sort((left, right) => {
    const seq = (ticket) => Number(String(ticket.id).replace(/^T-/, '')) || 0
    return seq(left) - seq(right)
  })
}

export async function readTicket(root, id) {
  const file = ticketPath(root, String(id ?? ''))
  if (!(await exists(file))) return null
  const text = await fs.readFile(file, 'utf8').catch(() => null)
  if (text === null) return null
  return parseTicket(text)
}

export async function writeTicket(root, ticket) {
  await fs.mkdir(ticketsDir(root), { recursive: true })
  await writeText(ticketPath(root, ticket.id), renderTicket(ticket))
  return ticketPath(root, ticket.id)
}

/** 把一场已关会议的每条行动项写成工单；返回新建的单与跳过的项。 */
export async function createTicketsFromMeeting(root, meeting, { at = nowIso() } = {}) {
  const source = meeting || {}
  if (source.status !== 'closed') return { ok: false, reason: '只有已结束的会议才能派工单' }
  const actions = Array.isArray(source.actions) ? source.actions : []
  if (!actions.length) return { ok: false, reason: '这场会议没有行动项' }
  const existing = await listTickets(root)
  let seq = nextTicketSeq(existing)
  const created = []
  const skipped = []
  for (const action of actions) {
    const title = clean(action && action.text)
    if (!title) {
      skipped.push({ reason: 'empty action text' })
      continue
    }
    const duplicate = existing.find((ticket) => ticket.source === (source.id || '') && ticket.title === title)
    if (duplicate) {
      skipped.push({ title, reason: `already tracked as ${duplicate.id}` })
      continue
    }
    const ticket = ticketFromAction(action, { meetingId: source.id || '', seq, at })
    ticket.notes.push({ at, text: `由会议 ${source.id || ''} 的行动项派生` })
    await writeTicket(root, ticket)
    created.push(ticket)
    seq += 1
  }
  return { ok: created.length > 0, created, skipped }
}

/** 迁移一张工单；非法迁移拒绝并说明下一步，合法迁移追加一条备注。 */
export async function moveTicket(root, id, to, { by = '', note = '', at = nowIso() } = {}) {
  const ticket = await readTicket(root, id)
  if (!ticket) return { ok: false, reason: `no ticket ${id}` }
  const verdict = canTransition(ticket.status, to)
  if (!verdict.ok) return { ok: false, reason: verdict.reason, from: ticket.status, to }
  if (verdict.noop) return { ok: true, ticket, noop: true }
  const next = String(to)
  if (next === 'doing' && !ticket.owner && !clean(by)) {
    return { ok: false, reason: '营不了工：doing 需要负责人，先 assign 一个 owner 或传 by' }
  }
  ticket.status = next
  ticket.updatedAt = at
  if (!ticket.owner && clean(by)) ticket.owner = clean(by)
  const text = clean(note) || `状态 → ${next}${clean(by) ? '（' + clean(by) + '）' : ''}`
  ticket.notes.push({ at, text })
  await writeTicket(root, ticket)
  // done 是终点，也是唯一需要回写会议的时刻：会议里那条行动项该打勾了。
  let reflected = null
  if (next === 'done' && ticket.source) {
    const meeting = await readMeeting(root, ticket.source)
    if (meeting) {
      const result = markMeetingActionDone(meeting, ticket)
      if (result.changed) {
        await writeText(meetingPath(root, meeting.id), renderMeeting(result.meeting))
        reflected = { meeting: meeting.id, action: ticket.title }
      } else {
        reflected = { meeting: meeting.id, action: null, reason: result.reason }
      }
    }
  }
  return { ok: true, ticket, reflected }
}

export async function createTicket(root, { text, owner = '', priority = '', source = '', at = nowIso() } = {}) {
  const title = clean(text)
  if (!title) return { ok: false, reason: 'a ticket needs a title' }
  const existing = await listTickets(root)
  const ticket = ticketFromAction({ text: title, owner, priority }, { meetingId: source, seq: nextTicketSeq(existing), at })
  await writeTicket(root, ticket)
  return { ok: true, ticket }
}

/** 改负责人/优先级（不动状态；状态只走 move）。 */
export async function assignTicket(root, id, { owner, priority, at = nowIso() } = {}) {
  const ticket = await readTicket(root, id)
  if (!ticket) return { ok: false, reason: `no ticket ${id}` }
  const nextOwner = clean(owner)
  const nextPriority = clean(priority)
  if (!nextOwner && !nextPriority) return { ok: false, reason: 'nothing to assign: pass owner and/or priority' }
  if (nextOwner) ticket.owner = nextOwner
  if (nextPriority) ticket.priority = nextPriority
  ticket.updatedAt = at
  ticket.notes.push({ at, text: `认领：负责人 ${ticket.owner || '（无主）'} · 优先级 ${ticket.priority}` })
  await writeTicket(root, ticket)
  return { ok: true, ticket }
}
