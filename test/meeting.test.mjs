/**
 * 会议室：把一场会开起来、记下来、收敛成决议与行动项。
 *
 * 断言的重点不是「跑通了」，而是四条能判真假的口径：
 *   1. 混合模式真的分派了（架构/风险走子智能体，其余自演）；
 *   2. 写下去的会议文件能被一字不差地读回来（round-trip）；
 *   3. 没有决议就不许关会，行动项必须带负责人才能进第二期；
 *   4. 关会后不许再发言，发言人不在名单里直接拒。
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

import {
  closeMeeting,
  convergeMeeting,
  DEFAULT_ROSTER,
  listMeetings,
  meetingBrief,
  meetingId,
  meetingPath,
  nextSpeakers,
  normalizeRoster,
  openMeeting,
  parseMeeting,
  recordStatement,
  renderMeeting,
  ROLE_LIBRARY,
} from '../host/meeting.js'
import { cleanupAll, tmpDir } from './helpers.mjs'

after(cleanupAll)

describe('会议室（角色名单与分派）', () => {
  test('default roster puts the two expensive seats on real subagents', () => {
    const roster = normalizeRoster()
    assert.deepEqual(roster.map((role) => role.role), [...DEFAULT_ROSTER])
    const architect = roster.find((role) => role.role === 'architect')
    const risk = roster.find((role) => role.role === 'risk')
    const dev = roster.find((role) => role.role === 'dev')
    assert.equal(architect.mode, 'subagent')
    assert.equal(risk.mode, 'subagent')
    assert.equal(dev.mode, 'self', 'the cheap seats are played by the main agent')
  })

  test('unknown roles are kept (and self-played), duplicates are dropped', () => {
    const roster = normalizeRoster(['dev', 'dev', 'security', { role: 'architect', mode: 'self' }])
    assert.deepEqual(roster.map((role) => role.role), ['dev', 'security', 'architect'])
    assert.equal(roster[1].mode, 'self')
    assert.equal(roster[2].mode, 'self', 'an explicit mode overrides the library default')
    assert.ok(Object.keys(ROLE_LIBRARY).length >= 6)
  })

  test('every participant gets a ready-to-paste prompt and a dispatch rule', () => {
    const meeting = { topic: '把看板做成会议室', agenda: '先定形态', roster: normalizeRoster() }
    const brief = meetingBrief(meeting, 'C:/proj')
    assert.equal(brief.length, 4)
    for (const item of brief) {
      assert.ok(item.prompt.includes('C:/proj'))
      assert.ok(item.prompt.includes('把看板做成会议室'))
      assert.match(item.prompt, item.mode === 'subagent' ? /用 subagent/ : /由你自己扮演/)
    }
  })
})

describe('会议室（收敛口径）', () => {
  test('a meeting without a decision cannot close', () => {
    const result = convergeMeeting({ decisions: [], actions: [{ owner: 'dev', text: '实现发言记录' }] })
    assert.equal(result.ok, false)
    assert.match(result.reason, /at least one decision/)
  })

  test('duplicate decisions collapse; action items keep their owner', () => {
    const result = convergeMeeting({
      summary: '先把会议室做出来',
      decisions: ['用 .pdsh/meetings 存会议', '用 .pdsh/meetings 存会议', '第二期再开工单'],
      actions: [{ owner: 'dev', text: '写 meeting.js', priority: 'P0' }, 'README 补一行'],
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.decisions, ['用 .pdsh/meetings 存会议', '第二期再开工单'])
    assert.equal(result.actions.length, 2)
    assert.equal(result.actions[0].owner, 'dev')
    assert.equal(result.actions[0].priority, 'P0')
    assert.equal(result.actions[1].owner, '')
    assert.match(result.warnings[0], /no owner/)
  })
})

describe('会议室（文件 round-trip）', () => {
  test('what renderMeeting writes, parseMeeting reads back unchanged', () => {
    const meeting = {
      id: '2026-12-12-room',
      topic: '会议室',
      agenda: '形态 / 成本 / 落地',
      status: 'closed',
      openedAt: '2026-12-12T00:00:00.000Z',
      closedAt: '2026-12-12T01:00:00.000Z',
      roster: normalizeRoster(['product', 'architect']),
      statements: [{ role: 'product', label: '产品', at: '2026-12-12T00:10:00.000Z', text: '先做会，再做企业' }],
      decisions: ['第一期只做会议室'],
      actions: [{ owner: 'dev', text: '写 meeting.js', priority: 'P0', done: false }],
      summary: '两期走',
    }
    const parsed = parseMeeting(renderMeeting(meeting))
    assert.equal(parsed.id, meeting.id)
    assert.equal(parsed.topic, '会议室')
    assert.equal(parsed.status, 'closed')
    assert.deepEqual(parsed.decisions, meeting.decisions)
    assert.equal(parsed.statements.length, 1)
    assert.equal(parsed.statements[0].role, 'product')
    assert.equal(parsed.statements[0].text, '先做会，再做企业')
    assert.deepEqual(parsed.actions.map((action) => action.owner), ['dev'])
    assert.equal(parsed.actions[0].priority, 'P0')
    assert.equal(parsed.summary, '两期走')
    assert.deepEqual(parsed.roster.map((role) => role.role), ['product', 'architect'])
    assert.equal(parsed.roster[1].mode, 'subagent', 'the dispatch mode survives the file')
  })
})

describe('会议室（一场真会）', () => {
  test('open -> speak -> close writes one markdown file with the whole trail', async () => {
    const root = await tmpDir('pdsh-meeting-')
    const opened = await openMeeting(root, { topic: '把看板做成会议室', agenda: '形态与成本', at: '2026-12-12T00:00:00.000Z' })
    assert.equal(opened.ok, true)
    assert.equal(opened.meeting.id, meetingId('把看板做成会议室', '2026-12-12T00:00:00.000Z'))

    const spoke = await recordStatement(root, opened.meeting.id, { role: 'product', text: '先把会做出来', at: '2026-12-02T00:10:00.000Z' })
    assert.equal(spoke.ok, true)
    assert.deepEqual(spoke.pending, ['architect', 'risk', 'dev'], 'the host knows who still has to speak')

    const bogus = await recordStatement(root, opened.meeting.id, { role: 'cto', text: '越权发言' })
    assert.equal(bogus.ok, false, 'a role that is not in the meeting cannot speak')

    const closed = await closeMeeting(root, opened.meeting.id, {
      summary: '两期走',
      decisions: ['第一期只做会议室'],
      actions: [{ owner: 'dev', text: '写 meeting.js', priority: 'P0' }],
    })
    assert.equal(closed.ok, true)

    const text = await fs.readFile(meetingPath(root, opened.meeting.id), 'utf8')
    assert.match(text, /# 会议 · 把看板做成会议室/)
    assert.match(text, /### \[product\] 产品/)
    assert.equal((text.match(/### /g) ?? []).length, 1, 'one statement, one heading')
    assert.match(text, /- \[ \] dev · 写 meeting.js · P0/)
    assert.match(text, /- 状态: closed/)
    assert.match(text, /# 会议 · 把看板做成会议室\n\n- id:/, 'a blank line keeps the heading a heading under any markdown renderer')
    assert.match(text, /\n\n## 发言\n\n### \[product\]/, 'and the section keeps its blank line too')
  })

  test('a closed meeting refuses new statements; an empty one cannot close', async () => {
    const root = await tmpDir('pdsh-meeting2-')
    const opened = await openMeeting(root, { topic: '空会' })
    const closedEmpty = await closeMeeting(root, opened.meeting.id, { decisions: [] })
    assert.equal(closedEmpty.ok, false)
    const early = await recordStatement(root, opened.meeting.id, { role: 'dev', text: '按时发言' })
    assert.equal(early.ok, true, 'still open, so it is accepted')
    const done = await closeMeeting(root, opened.meeting.id, { decisions: ['结论'] })
    assert.equal(done.ok, true)
    const late = await recordStatement(root, opened.meeting.id, { role: 'dev', text: '关会后发言' })
    assert.equal(late.ok, false)
    assert.match(late.reason, /already closed/)
  })

  test('listMeetings reports the newest first and survives an empty project', async () => {
    const root = await tmpDir('pdsh-meeting3-')
    assert.deepEqual(await listMeetings(root), [], 'no meetings dir is not an error')
    await openMeeting(root, { topic: '甲', at: '2026-12-10T00:00:00.000Z' })
    await openMeeting(root, { topic: '乙', at: '2026-12-12T00:00:00.000Z' })
    const list = await listMeetings(root)
    assert.equal(list.length, 2)
    assert.equal(list[0].topic, '乙', 'newest first')
    assert.equal(list[0].status, 'open')
    assert.equal(nextSpeakers({ roster: normalizeRoster(), statements: [] }).complete, false)
    assert.equal(nextSpeakers({}).pending.length, 0)
  })
})
