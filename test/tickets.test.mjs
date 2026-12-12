/**
 * 企业（第二期）：行动项 → 工单 → 状态流转。
 *
 * 断言的重点是四条口径：
 *   1. 状态机挡住越权迁移（open 不能直接 done，done 不能复活）；
 *   2. doing 必须有负责人，没有就不许营；
 *   3. 会议派单幂等：同一场会议重复派不会造重复工单；
 *   4. 工单文件 round-trip（renderTicket ⇄ parseTicket）。
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import {
  assignTicket,
  canTransition,
  createTicket,
  createTicketsFromMeeting,
  listTickets,
  markMeetingActionDone,
  moveTicket,
  nextTicketSeq,
  parseTicket,
  readTicket,
  renderTicket,
  TICKET_STATUSES,
  TICKET_TRANSITIONS,
  ticketBoard,
  ticketFromAction,
  ticketsDir,
} from '../host/tickets.js'
import { cleanupAll, tmpDir } from './helpers.mjs'

after(cleanupAll)

describe('工单状态机', () => {
  test('the table only allows the transitions it lists', () => {
    assert.deepEqual([...TICKET_TRANSITIONS.open], ['doing', 'blocked'])
    assert.deepEqual([...TICKET_TRANSITIONS.done], [], 'done is final: no reopening')
    assert.equal(canTransition('open', 'done').ok, false)
    assert.match(canTransition('open', 'done').reason, /not allowed/)
    assert.equal(canTransition('doing', 'review').ok, true)
    assert.equal(canTransition('review', 'doing').ok, true, 'review can send work back')
    assert.equal(canTransition('blocked', 'open').ok, true, 'a blocked ticket goes back to the inbox')
    assert.equal(canTransition('done', 'doing').ok, false)
    assert.equal(canTransition('open', 'open').noop, true)
    assert.equal(canTransition('open', 'invented').ok, false)
    assert.match(canTransition('open', 'invented').reason, /unknown status/)
  })

  test('the five statuses are the whole vocabulary', () => {
    assert.deepEqual([...TICKET_STATUSES], ['open', 'doing', 'review', 'done', 'blocked'])
  })
})

describe('工单形状', () => {
  test('an action item becomes an open ticket with a stable id', () => {
    const ticket = ticketFromAction({ owner: 'dev', text: '面板收口', priority: 'P0' }, { meetingId: 'm1', seq: 3 })
    assert.equal(ticket.id, 'T-3')
    assert.equal(ticket.status, 'open')
    assert.equal(ticket.owner, 'dev')
    assert.equal(ticket.priority, 'P0')
    assert.equal(ticket.source, 'm1')
    assert.equal(ticket.title, '面板收口')
  })

  test('ids never reuse a number', () => {
    assert.equal(nextTicketSeq([]), 1)
    assert.equal(nextTicketSeq(['T-1', 'T-7', { id: 'T-3' }]), 8)
    assert.equal(nextTicketSeq(['T-abc', 'junk']), 1)
  })

  test('renderTicket and parseTicket are inverses', () => {
    const ticket = {
      id: 'T-9',
      title: '写状态机',
      status: 'review',
      owner: 'dev',
      priority: 'P1',
      source: '2026-12-11-x',
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T01:00:00.000Z',
      notes: [{ at: '2026-12-12T01:00:00.000Z', text: '状态 → review' }],
    }
    const parsed = parseTicket(renderTicket(ticket))
    assert.equal(parsed.id, 'T-9')
    assert.equal(parsed.title, '写状态机')
    assert.equal(parsed.status, 'review')
    assert.equal(parsed.owner, 'dev')
    assert.equal(parsed.priority, 'P1')
    assert.equal(parsed.source, '2026-12-11-x')
    assert.equal(parsed.notes.length, 1)
    assert.equal(parsed.notes[0].text, '状态 → review')
  })

  test('the board keeps every column, even the empty ones', () => {
    const board = ticketBoard([{ id: 'T-1', status: 'doing' }, { id: 'T-2', status: 'open' }])
    assert.equal(board.length, 5)
    assert.deepEqual(board.map((column) => column.status), ['open', 'doing', 'review', 'done', 'blocked'])
    assert.equal(board[0].tickets.length, 1)
    assert.equal(board[2].tickets.length, 0, 'an empty column is still a column')
  })
})

describe('工单落盘（一场真派单）', () => {
  test('a closed meeting turns its actions into tickets exactly once', async () => {
    const root = await tmpDir('pdsh-ticket-')
    const meeting = {
      id: '2026-12-11-room',
      status: 'closed',
      actions: [
        { owner: 'dev', text: '面板收口', priority: 'P0' },
        { owner: 'architect', text: '状态机设计', priority: 'P1' },
        { text: '' },
      ],
    }
    const first = await createTicketsFromMeeting(root, meeting)
    assert.equal(first.ok, true)
    assert.equal(first.created.length, 2)
    assert.equal(first.created[0].id, 'T-1')
    assert.equal(first.created[1].id, 'T-2')
    assert.equal(first.skipped.length, 1, 'an empty action is skipped, not turned into a blank ticket')

    const second = await createTicketsFromMeeting(root, meeting)
    assert.equal(second.created.length, 0, 're-running the same meeting does not duplicate work')
    assert.match(second.skipped[0].reason, /already tracked/)

    const list = await listTickets(root)
    assert.equal(list.length, 2)
    assert.equal(list[0].title, '面板收口')
  })

  test('an open meeting or an actionless one cannot dispatch', async () => {
    const root = await tmpDir('pdsh-ticket2-')
    assert.equal((await createTicketsFromMeeting(root, { id: 'm', status: 'open', actions: [{ text: 'x' }] })).ok, false)
    assert.equal((await createTicketsFromMeeting(root, { id: 'm', status: 'closed', actions: [] })).ok, false)
  })

  test('a ticket cannot enter doing without an owner, and legal moves are recorded', async () => {
    const root = await tmpDir('pdsh-ticket3-')
    const created = await createTicket(root, { text: '修 bug', priority: 'P1' })
    assert.equal(created.ok, true)
    const id = created.ticket.id

    const noOwner = await moveTicket(root, id, 'doing')
    assert.equal(noOwner.ok, false)
    assert.match(noOwner.reason, /负责人/)

    const claimed = await moveTicket(root, id, 'doing', { by: 'dev' })
    assert.equal(claimed.ok, true)
    assert.equal(claimed.ticket.owner, 'dev', 'the claimer becomes the owner')
    assert.equal(claimed.ticket.status, 'doing')

    const illegal = await moveTicket(root, id, 'done')
    assert.equal(illegal.ok, false, 'doing cannot jump straight to done')

    const toReview = await moveTicket(root, id, 'review', { note: '提审' })
    assert.equal(toReview.ok, true)
    const toDone = await moveTicket(root, id, 'done', { by: 'test' })
    assert.equal(toDone.ok, true)
    assert.equal((await readTicket(root, id)).status, 'done')

    const revived = await moveTicket(root, id, 'doing')
    assert.equal(revived.ok, false, 'a finished ticket does not come back')
    assert.match(revived.reason, /nowhere/)
  })

  test('assign changes who owns it, not what state it is in', async () => {
    const root = await tmpDir('pdsh-ticket4-')
    const created = await createTicket(root, { text: '写文档' })
    const assigned = await assignTicket(root, created.ticket.id, { owner: 'product', priority: 'P2' })
    assert.equal(assigned.ok, true)
    assert.equal(assigned.ticket.owner, 'product')
    assert.equal(assigned.ticket.status, 'open', 'assigning is not starting')
    assert.equal((await assignTicket(root, created.ticket.id, {})).ok, false)
  })

  test('finishing a ticket ticks its action item back in the meeting it came from', async () => {
    const root = await tmpDir('pdsh-ticket6-')
    const { closeMeeting, openMeeting, readMeeting: readMeetingFile, recordStatement } = await import('../host/meeting.js')

    const opened = await openMeeting(root, { topic: '回写闭环', at: '2026-12-12T00:00:00.000Z' })
    const meetingId = opened.meeting.id
    await recordStatement(root, meetingId, { role: 'dev', text: '这条要做' })
    await closeMeeting(root, meetingId, {
      decisions: ['做'],
      actions: [{ owner: 'dev', text: '把勾打上', priority: 'P1' }],
    })

    const meeting = await readMeetingFile(root, meetingId)
    const dispatched = await createTicketsFromMeeting(root, meeting)
    const ticketId = dispatched.created[0].id
    assert.equal(dispatched.created[0].source, meetingId, 'the ticket remembers where it came from')

    await moveTicket(root, ticketId, 'doing', { by: 'dev' })
    await moveTicket(root, ticketId, 'review')
    const done = await moveTicket(root, ticketId, 'done', { by: 'lead' })
    assert.equal(done.ok, true)
    assert.equal(done.reflected.meeting, meetingId)
    assert.equal(done.reflected.action, '把勾打上', 'the tool reports which action it ticked')

    const after = await readMeetingFile(root, meetingId)
    assert.equal(after.actions[0].done, true, 'the meeting file now shows [x]')
  })

  test('a ticket whose meeting no longer matches is finished without inventing a tick', async () => {
    const root = await tmpDir('pdsh-ticket7-')
    const { closeMeeting, openMeeting } = await import('../host/meeting.js')
    const opened = await openMeeting(root, { topic: '孤儿单', at: '2026-12-12T00:00:00.000Z' })
    await closeMeeting(root, opened.meeting.id, { decisions: ['做'], actions: [{ owner: 'dev', text: '会里这条' }] })
    const orphan = await createTicket(root, { text: '会里没有这条', owner: 'dev', source: opened.meeting.id })
    await moveTicket(root, orphan.ticket.id, 'doing', { by: 'dev' })
    await moveTicket(root, orphan.ticket.id, 'review')
    const done = await moveTicket(root, orphan.ticket.id, 'done')
    assert.equal(done.ok, true, 'the ticket itself still finishes')
    assert.equal(done.reflected.action, null)
    assert.match(done.reflected.reason, /no matching action/)
  })

  test('markMeetingActionDone is a pure, idempotent decision', () => {
    const meeting = { id: 'm1', actions: [{ owner: 'dev', text: 'a', done: false }, { owner: 'dev', text: 'b' }] }
    const first = markMeetingActionDone(meeting, { title: 'b', source: 'm1', updatedAt: '2026-12-12T02:00:00.000Z' })
    assert.equal(first.changed, true)
    assert.equal(first.meeting.actions[1].done, true)
    assert.equal(first.meeting.actions[0].done, false, 'only the matching item is ticked')
    const again = markMeetingActionDone(first.meeting, { title: 'b', source: 'm1' })
    assert.equal(again.changed, false, 'already ticked: nothing to do twice')
    assert.equal(markMeetingActionDone(meeting, { title: 'b', source: 'other' }).changed, false)
    assert.match(markMeetingActionDone(meeting, { title: 'b', source: 'other' }).reason, /another meeting/)
    assert.equal(markMeetingActionDone(meeting, { title: 'b' }).reason, 'ticket came from no meeting')
    assert.equal(meeting.actions[1].done, undefined, 'the input meeting is never mutated')
  })

  test('an empty project is an empty board, not an error', async () => {
    const root = await tmpDir('pdsh-ticket5-')
    assert.deepEqual(await listTickets(root), [])
    assert.equal(await readTicket(root, 'T-404'), null, 'a missing ticket is null, not a phantom')
    assert.ok(ticketsDir(root).endsWith('tickets'))
    assert.equal((await createTicket(root, {})).ok, false, 'a ticket needs a title')
  })
})
