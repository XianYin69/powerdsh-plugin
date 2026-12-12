/**
 * Dialogue journal: the conversation itself, recorded per turn.
 *
 * `renderTurn` is pure; `recordTurn` is the wiring (cursor + active task +
 * append) and is driven here through a fake `Session` — the same shape the
 * real one exposes (`seq`, `firstLiveSeq`, `snapshotEvents(from, to)`).
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { messageText, recordTurn, renderTurn, stripHarnessBlocks } from '../host/surface.js'
import { journalDir, saveState } from '../host/core.js'
import { appendJournal, trimJournal } from '../host/memory.js'
import { cleanupAll, listFiles, makeFakeSession, makeRepo, read } from './helpers.mjs'

after(cleanupAll)

const userEvent = (text, source) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], ...(source ? { source } : {}) } })
const assistantEvent = (text) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
const toolEvent = (name) => ({ type: 'tool/call', data: { name } })
const startEvent = (turn) => ({ type: 'turn/start', data: { turn } })


describe('messageText', () => {
  test('keeps text blocks, drops reasoning and tool blocks', () => {
    const message = {
      content: [
        { type: 'text', text: '  第一段  ' },
        { type: 'reasoning', text: '内心戏不要' },
        { type: 'tool-call', id: 't1', name: 'Bash', arguments: '{}' },
        { type: 'text', text: '' },
        { type: 'text', text: '第二段' },
      ],
    }
    assert.equal(messageText(message), '第一段\n第二段')
    assert.equal(messageText({ content: [] }), '')
    assert.equal(messageText(undefined), '')
    assert.equal(messageText({ content: [{ type: 'reasoning', text: 'x' }] }), '')
  })
})

describe('harness wrappers (the journal records the human, not the context)', () => {
  test('stripHarnessBlocks removes injected wrappers and keeps the words', () => {
    const raw = '已重启\n\n<system-reminder>\n## PowerDSH 项目记忆\n一大段注入\n</system-reminder>'
    assert.equal(stripHarnessBlocks(raw), '已重启')
    assert.equal(stripHarnessBlocks('<referenced-sessions>[{"a":1}]</referenced-sessions>真问题'), '真问题')
    assert.equal(stripHarnessBlocks('<system-reminder>只有注入</system-reminder>'), '')
    // ordinary prose that merely contains < and > is untouched
    assert.equal(stripHarnessBlocks('a < b 且 c > d'), 'a < b 且 c > d')
    assert.equal(stripHarnessBlocks(undefined), '')
  })

  test('a turn whose user text is only a reminder records no user section', () => {
    const text = renderTurn({
      turn: 1,
      events: [userEvent('<system-reminder>整段注入</system-reminder>'), assistantEvent('好的')],
    })
    assert.doesNotMatch(text, /\*\*用户\*\*/)
    assert.doesNotMatch(text, /整段注入/)
    assert.match(text, /\*\*助手\*\*/)
  })

  test('a real question beside a reminder keeps the question only', () => {
    const text = renderTurn({
      turn: 2,
      events: [userEvent('这个项目还能跑吗\n\n<system-reminder>注入</system-reminder>')],
    })
    assert.match(text, /这个项目还能跑吗/)
    assert.doesNotMatch(text, /注入/)
  })

  // Measured on a live session (2026-12-11): the PTC batching guidance arrives as its
  // OWN `user/message` with source.kind 'dsh-ops:batching-guidance', and every journal
  // turn recorded "# Batch tool calls … ## Step 0 - the plan line" as the user's words —
  // the real request then got truncated at journalTurnMaxChars.
  test('runtime context is not the user: only dialogue is journalled', () => {
    const scaffolding = '# Batch tool calls\n\n## Core rules\n\n1. **Call tools only inside run_code**.\n\n## Step 0 - the plan line'
    const events = [
      userEvent('做', { kind: 'user' }),
      userEvent(scaffolding, { kind: 'dsh-ops:batching-guidance', contributor: 'batching-guidance', revision: '9', turn: 1, step: 1 }),
      userEvent('<system-reminder>当前工作目录…</system-reminder>', { kind: 'runtime-context', form: 'snapshot' }),
      userEvent('Time sampled while preparing turn 1', { kind: 'time-context' }),
      userEvent('<system-reminder>技能目录</system-reminder>', { kind: 'skill-catalog', form: 'catalog' }),
      assistantEvent('好'),
    ]
    const text = renderTurn({ turn: 13, events })
    assert.match(text, /### 第 13 轮/)
    assert.match(text, /做/)
    assert.doesNotMatch(text, /Batch tool calls|Core rules|Step 0 - the plan line|当前工作目录|Time sampled|技能目录/)
    // 负控 1：缺 source 的老日志仍当人话（老流水不能被洗空）
    assert.match(renderTurn({ turn: 1, events: [userEvent('老的用户消息')] }), /老的用户消息/)
    // 负控 2：自动续推照旧保留，且仍标成「自动续推」
    const auto = renderTurn({ turn: 1, events: [userEvent('[PowerDSH 自动续推 1/8] 推进', { kind: 'powerdsh' })] })
    assert.match(auto, /\*\*用户（自动续推）\*\*：/)
  })
})

describe('renderTurn', () => {
  test('renders user and assistant text in order, under a turn header', () => {
    const text = renderTurn({
      turn: 3,
      reason: 'completed',
      at: '2026-12-07T12:00:00.000Z',
      events: [startEvent(3), userEvent('帮我看下自测'), assistantEvent('自测 60 例全绿'), { type: 'turn/end', data: { turn: 3 } }],
    })
    assert.match(text, /^### 第 3 轮 · 2026-12-07T12:00:00\.000Z · completed\n/)
    assert.match(text, /\*\*用户\*\*：/)
    assert.match(text, /帮我看下自测/)
    assert.match(text, /\*\*助手\*\*：/)
    assert.match(text, /自测 60 例全绿/)
    assert.ok(text.indexOf('帮我看下自测') < text.indexOf('自测 60 例全绿'), 'chronological order')
    assert.ok(text.endsWith('\n'))
  })

  test('consecutive blocks by one speaker merge into a single section', () => {
    const text = renderTurn({
      turn: 1,
      events: [
        userEvent('做吧'),
        assistantEvent('先看日志'),
        { type: 'tool/call', data: { name: 'Read' } },
        assistantEvent('问题在字典'),
        assistantEvent('改好了'),
      ],
    })
    assert.equal((text.match(/\*\*助手\*\*/g) || []).length, 1, 'one turn = one assistant section')
    for (const part of ['先看日志', '问题在字典', '改好了']) assert.ok(text.includes(part))
    assert.match(text, /工具：Read/)
  })

  test('a continuation directive is never merged into a human message', () => {
    const text = renderTurn({
      turn: 2,
      events: [userEvent('我自己打的'), userEvent('[PowerDSH 自动续推] 推进', { kind: 'powerdsh' })],
    })
    assert.equal((text.match(/\*\*用户/g) || []).length, 2, 'different authors, different sections')
  })

  test('marks a plugin-generated continuation as such', () => {
    const text = renderTurn({ turn: 1, events: [userEvent('[PowerDSH 自动续推 1/8] …', { kind: 'powerdsh' })] })
    assert.match(text, /\*\*用户（自动续推）\*\*：/)
    const human = renderTurn({ turn: 1, events: [userEvent('我自己打的')] })
    assert.doesNotMatch(human, /自动续推/)
    assert.match(human, /\*\*用户\*\*：/)
  })

  test('summarises tool names once, in first-use order, capped at 12', () => {
    const events = [userEvent('跑一下'), ...Array.from({ length: 20 }, (_, i) => toolEvent(`tool${i}`)), toolEvent('tool0')]
    const text = renderTurn({ turn: 1, events })
    const line = text.split('\n').find((l) => l.startsWith('工具：'))
    assert.ok(line)
    const names = line.slice(3).split(', ')
    assert.equal(names.length, 12)
    assert.equal(names[0], 'tool0')
    assert.equal(new Set(names).size, 12, 'no duplicate tool names')
  })

  test('nothing worth recording renders as an empty string', () => {
    assert.equal(renderTurn({ turn: 1, events: [] }), '')
    assert.equal(renderTurn({}), '')
    assert.equal(renderTurn({ turn: 1, events: [startEvent(1), { type: 'tool/result', data: {} }] }), '')
    // a message with only reasoning is not dialogue
    assert.equal(
      renderTurn({ turn: 1, events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'x' }] } } }] }),
      '',
    )
  })

  test('a tool-only turn still records what ran', () => {
    const text = renderTurn({ turn: 2, events: [startEvent(2), toolEvent('Bash')] })
    assert.match(text, /### 第 2 轮/)
    assert.match(text, /工具：Bash/)
  })

  test('truncates at maxChars and says so', () => {
    const long = 'x'.repeat(5000)
    const text = renderTurn({ turn: 1, events: [userEvent(long)], maxChars: 300 })
    assert.ok(text.length < 400, `got ${text.length}`)
    assert.match(text, /本轮记录截断，原文 \d+ 字符/)
  })
})

describe('recordTurn', () => {
  test('appends the turn to an ad-hoc journal and advances its cursor', async () => {
    const { root } = await makeRepo()
    const session = makeFakeSession([startEvent(1), userEvent('你好'), assistantEvent('收到')], { id: 's-adhoc' })
    const result = await recordTurn(session, { turn: 1, reason: 'completed' }, root, { journalTurns: true })
    assert.equal(result.ok, true)
    assert.equal(result.task, 'ad-hoc')
    const files = await listFiles(journalDir(root))
    assert.equal(files.length, 1)
    assert.match(files[0], /-ad-hoc\.md$/)
    const text = await read(path.join(journalDir(root), files[0]))
    assert.match(text, /# Journal ad-hoc/)
    assert.match(text, /### 第 1 轮/)
    assert.match(text, /你好/)
    assert.match(text, /收到/)
    assert.deepEqual(session.calls, [[0, session.seq]], 'read the log from the first live event to the tip')
  })

  test('the same turn is never written twice', async () => {
    const { root } = await makeRepo()
    const session = makeFakeSession([startEvent(1), userEvent('一次')], { id: 's-once' })
    assert.equal((await recordTurn(session, { turn: 1 }, root, {})).ok, true)
    // cursor is now at the tip, so a replayed event renders nothing
    const again = await recordTurn(session, { turn: 1 }, root, {})
    assert.equal(again.ok, false)
    assert.equal(again.reason, 'empty-turn')
    const files = await listFiles(journalDir(root))
    const text = await read(path.join(journalDir(root), files[0]))
    assert.equal(text.match(/一次/g).length, 1)
  })

  test('an active task owns the journal file', async () => {
    const { root } = await makeRepo()
    await fs.mkdir(path.join(root, '.pdsh'), { recursive: true })
    await saveState(root, { activeTask: { id: 'task-004', goal: 'g', branch: 'PowerDSH-task-004' }, taskSeq: 4, lastCommit: null, warnings: [] })
    const session = makeFakeSession([startEvent(2), userEvent('任务里的对话')], { id: 's-task' })
    const result = await recordTurn(session, { turn: 2 }, root, {})
    assert.equal(result.ok, true)
    assert.equal(result.task, 'task-004')
    assert.match(result.file, /-task-004\.md$/)
  })

  test('the switch, a missing session and a broken log all fail quiet', async () => {
    const { root } = await makeRepo()
    const off = await recordTurn(makeFakeSession([]), { turn: 1 }, root, { journalTurns: false })
    assert.deepEqual(off, { ok: false, reason: 'disabled' })
    assert.deepEqual(await recordTurn(undefined, { turn: 1 }, root, {}), { ok: false, reason: 'no-session-or-root' })
    assert.deepEqual(await recordTurn(makeFakeSession([], { id: 's2' }), { turn: 1 }, undefined, {}), {
      ok: false,
      reason: 'no-session-or-root',
    })
    // a session without snapshotEvents is not fatal
    const bare = { id: 's3', seq: 5 }
    const result = await recordTurn(bare, { turn: 1 }, root, {})
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'empty-turn')
    // nothing was written by any of the above
    assert.deepEqual(await listFiles(journalDir(root)), [])
  })
})

describe('trimJournal (an ad-hoc journal must not grow forever)', () => {
  test('keeps only the newest N turns and preserves the header', async () => {
    const { root } = await makeRepo()
    for (let i = 1; i <= 12; i += 1) {
      await appendJournal(root, 'ad-hoc', `### 第 ${i} 轮 · 2026-12-07T00:00:0${i % 10}.000Z · completed\n\n**用户**：\n\n第 ${i} 句\n`)
    }
    const before = await read(`${journalDir(root)}/${(await listFiles(journalDir(root)))[0]}`)
    assert.equal((before.match(/### 第 /g) || []).length, 12)
    const result = await trimJournal(root, 'ad-hoc', 5)
    assert.equal(result.trimmed, 7)
    const after = await read(`${journalDir(root)}/${(await listFiles(journalDir(root)))[0]}`)
    assert.match(after, /^# Journal ad-hoc/, 'header survives')
    assert.equal((after.match(/### 第 /g) || []).length, 5)
    assert.match(after, /第 12 句/, 'the newest turn survives')
    assert.doesNotMatch(after, /第 1 句\b/)
  })

  test('does nothing for task journals (they are deleted at close) or small files', async () => {
    const { root } = await makeRepo({ name: 'trim-task' })
    await appendJournal(root, 'task-001', '### 第 1 轮\n\nx\n')
    assert.deepEqual(await trimJournal(root, 'task-001', 1), { trimmed: 0 })
    const small = await makeRepo({ name: 'trim-small' })
    await appendJournal(small.root, 'ad-hoc', '### 第 1 轮\n\nx\n')
    assert.deepEqual(await trimJournal(small.root, 'ad-hoc', 5), { trimmed: 0 })
  })
})
