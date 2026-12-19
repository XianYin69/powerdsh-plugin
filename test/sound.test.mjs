/**
 * 提示音台账（host/sound.js）：只记「需要用户注意」的事件，不发声音。
 *
 * 三件事要测死：
 *   1. 事件按会话隔离、按 seq 单调递增——客户端靠游标拉增量，串了就会
 *      在 A 会话里播 B 会话的提示音；
 *   2. 同类事件在窗口内合并——一轮里 turn/end 与决策卡同时发生只响一次；
 *   3. 坏 JSON / 越界 kind 不会把整条线弄挂（提示音是增强，不是功能）。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

import { SOUND_KINDS, normalizeSoundStore, readSoundStore, recordNotify, soundEvents, soundPath } from '../host/sound.js'
import { cleanupAll, isolateHome } from './helpers.mjs'

before(async () => {
  await isolateHome()
})
after(cleanupAll)

describe('sound store', () => {
  test('every announced kind is accepted; an unknown kind is ignored', async () => {
    for (const kind of SOUND_KINDS) {
      assert.equal(await recordNotify('s-kinds', kind), true, `${kind} should be recorded`)
    }
    assert.equal(await recordNotify('s-kinds', 'nope'), false)
    assert.equal(await recordNotify('s-kinds', ''), false)
    assert.equal(await recordNotify('', 'issue'), false, 'no session means nobody to notify')
  })

  test('seq increases monotonically and the cursor only returns newer events', async () => {
    await recordNotify('s-cursor', 'turn-complete')
    await recordNotify('s-cursor', 'issue')
    const first = await soundEvents('s-cursor', 0)
    assert.equal(first.events.length, 2)
    const cursor = first.seq
    assert.ok(cursor > 0)

    await recordNotify('s-cursor', 'task-done')
    const after = await soundEvents('s-cursor', cursor)
    assert.equal(after.events.length, 1)
    assert.equal(after.events[0].kind, 'task-done')
    assert.ok(after.events[0].seq > cursor)
  })

  test('sessions do not see each other\u2019s events', async () => {
    await recordNotify('s-a', 'issue')
    await recordNotify('s-b', 'error')
    const a = await soundEvents('s-a', 0)
    const b = await soundEvents('s-b', 0)
    assert.deepEqual(a.events.map((e) => e.kind), ['issue'])
    assert.deepEqual(b.events.map((e) => e.kind), ['error'])
  })

  test('the same kind inside the coalesce window is recorded once', async () => {
    let now = 1_000_000
    const clock = () => now
    assert.equal(await recordNotify('s-coalesce', 'turn-complete', { now: clock }), true)
    now += 200
    assert.equal(await recordNotify('s-coalesce', 'turn-complete', { now: clock }), false, 'too soon: merged')
    // 不同 kind 不合并
    assert.equal(await recordNotify('s-coalesce', 'error', { now: clock }), true)
    // 过了窗口再记一次
    now += 5000
    assert.equal(await recordNotify('s-coalesce', 'turn-complete', { now: clock }), true)
    const events = await soundEvents('s-coalesce', 0)
    assert.deepEqual(events.events.map((e) => e.kind), ['turn-complete', 'error', 'turn-complete'])
  })

  test('a corrupt store normalizes to an empty ledger instead of throwing', async () => {
    assert.deepEqual(normalizeSoundStore(null), { version: 1, seq: 0, sessions: {} })
    assert.deepEqual(normalizeSoundStore('nonsense').sessions, {})
    const mixed = normalizeSoundStore({
      seq: 5,
      sessions: {
        ok: { seq: 3, events: [{ seq: 3, kind: 'issue', at: 'x' }] },
        bad: { seq: 'no', events: 'nope' },
        broken: null,
      },
    })
    // 坏值不抛错：能救的救（ok），救不了的降级成空桶（bad 的 'nope' 事件被丢掉），
    // 整体为 null 的条目直接不出现。
    assert.deepEqual(Object.keys(mixed.sessions).sort(), ['bad', 'ok'])
    assert.equal(mixed.sessions.ok.events.length, 1)
    assert.deepEqual(mixed.sessions.bad.events, [])
    assert.equal(mixed.sessions.bad.seq, 0)
  })

  test('the ledger lands under DSH_HOME/powerdsh so it survives a host restart', async () => {
    await recordNotify('s-disk', 'task-done')
    const raw = JSON.parse(await fs.readFile(soundPath(), 'utf8'))
    assert.equal(raw.sessions['s-disk'].events.at(-1).kind, 'task-done')
    // 重启后的读回路径（readSoundStore）拿到的是同一份
    const store = await readSoundStore()
    assert.ok(store.sessions['s-disk'])
  })

  test('an unknown session reads back empty rather than inventing one', async () => {
    const none = await soundEvents('s-never-seen', 0)
    assert.deepEqual(none.events, [])
    assert.equal(none.seq, 0)
    const noSession = await soundEvents('', 0)
    assert.deepEqual(noSession.events, [])
  })
})
