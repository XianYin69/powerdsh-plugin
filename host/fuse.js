/**
 * 融合层：把会议室、工单、记忆这三条线接起来。
 *
 * 以前它们各写各的文件——会议收敛完就停在 `.pdsh/meetings/`，工单走到 done 就停在
 * `.pdsh/tickets/`，记忆只认任务蒸馏出来的节点。结果是同一件事要在三个地方各说一遍。
 *
 * 这里定两条接缝：
 *   1. 会议关闭 → 决议与行动项蒸馏成记忆节点（可写全局作用域）。
 *   2. 工单 done → 结论蒸馏成记忆节点。
 * 节点格式与任务蒸馏完全一致，所以检索、注入、面板都不用为它开新路径。
 */
import { GLOBAL_SCOPE, scopeRoot } from './core.js'
import { buildIndex, writeNode } from './memory.js'

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

/** 行动项既可能是字符串，也可能是 `{owner, text}`；统一成一行可读文本。 */
function actionText(action) {
  if (action && typeof action === 'object') {
    const owner = clean(action.owner)
    const text = clean(action.text ?? action.title)
    if (text) return owner ? `${owner}：${text}` : text
    return owner
  }
  return clean(action)
}

/** 会议 → 记忆节点。空会议（没有决议也没有行动项）不写，避免垃圾节点。 */
export async function distillMeeting(root, meeting, scope = 'project') {
  const decisions = Array.isArray(meeting?.decisions) ? meeting.decisions.map(clean).filter(Boolean) : []
  const actions = Array.isArray(meeting?.actions) ? meeting.actions.map(actionText).filter(Boolean) : []
  if (!decisions.length && !actions.length) return { ok: false, reason: '会议没有决议也没有行动项，不写节点' }

  const target = scopeRoot(scope, root)
  const topic = clean(meeting?.topic) || clean(meeting?.id) || '未命名会议'
  const lines = []
  if (clean(meeting?.summary)) lines.push(`## 结论\n\n${clean(meeting.summary)}`)
  if (decisions.length) lines.push(`## 决议\n\n${decisions.map((item) => `- ${item}`).join('\n')}`)
  if (actions.length) lines.push(`## 行动项\n\n${actions.map((item) => `- ${item}`).join('\n')}`)
  lines.push(`## 出处\n\n会议 \`${meeting?.id ?? '?'}\`（${meeting?.status ?? 'closed'}）`)

  const entry = await writeNode(
    target,
    {
      title: `会议：${topic}`,
      summary: clean(meeting?.summary) || decisions[0] || actions[0] || '',
      body: lines.join('\n\n'),
      tags: ['会议', '决议'],
    },
    `meeting:${meeting?.id ?? 'unknown'}`,
  )
  await buildIndex(target)
  return { ok: true, id: entry.id, scope: scope === 'global' ? 'global' : 'project' }
}

/** 工单 done → 记忆节点。只记结论与最后的处理说明。 */
export async function distillTicket(root, ticket, scope = 'project') {
  if (!ticket) return { ok: false, reason: 'no ticket' }
  const target = scopeRoot(scope, root)
  const notes = Array.isArray(ticket.notes) ? ticket.notes.slice(-3).map((note) => `- ${clean(note?.text)}`) : []
  const body = [
    `## 工单\n\n${clean(ticket.text)}`,
    `## 状态\n\n${clean(ticket.status)}${ticket.owner ? ` · 负责人 ${clean(ticket.owner)}` : ''}`,
    notes.length ? `## 处理记录\n\n${notes.join('\n')}` : '',
    `## 出处\n\n工单 \`${ticket.id}\`${ticket.source ? `（来源会议 \`${ticket.source}\`）` : ''}`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const entry = await writeNode(
    target,
    {
      title: `工单：${clean(ticket.text).slice(0, 40) || ticket.id}`,
      summary: clean(ticket.text),
      body,
      tags: ['工单', clean(ticket.priority) || 'normal'].filter(Boolean),
    },
    `ticket:${ticket.id}`,
  )
  await buildIndex(target)
  return { ok: true, id: entry.id, scope: scope === 'global' ? 'global' : 'project' }
}

/**
 * 工作台状态段：把「有几场会没收敛、几张单没关、全局记忆有多少条」压成几行，
 * 让 DSH 的智能体一眼看到手里还有什么。没有内容时返回空字符串（不占预算）。
 */
export function workbenchSection({ meetings = [], tickets = [], globalNodes = 0, blindSpots = '' } = {}) {
  const openMeetings = meetings.filter((item) => item?.status !== 'closed')
  const openTickets = tickets.filter((item) => item?.status !== 'done')
  const lines = []
  if (openMeetings.length) {
    lines.push(`- 未收敛会议 ${openMeetings.length}：${openMeetings.slice(0, 3).map((item) => clean(item.topic) || item.id).join(' / ')}`)
  }
  if (openTickets.length) {
    const byStatus = {}
    for (const ticket of openTickets) byStatus[ticket.status || 'open'] = (byStatus[ticket.status || 'open'] ?? 0) + 1
    const detail = Object.entries(byStatus)
      .map(([status, count]) => `${status} ${count}`)
      .join(' · ')
    lines.push(`- 未完成工单 ${openTickets.length}（${detail}）`)
  }
  if (globalNodes > 0) lines.push(`- 全局记忆 ${globalNodes} 条（pdsh_memory_search {scope:"global"} 可检索）`)
  // 元认知：记忆没覆盖/不可靠的方面。空字符串 = 没有盲区，不占预算。
  if (blindSpots) lines.push(blindSpots)
  if (!lines.length) return ''
  return ['## 工作台（会议 · 工单 · 全局记忆 · 盲区）', '', ...lines, '', '收尾顺序：先收敛会议 → 再派工单 → 完成的工单会蒸馏成记忆节点。'].join('\n')
}
