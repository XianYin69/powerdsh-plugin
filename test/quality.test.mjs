/**
 * 机器判据：跑项目自己的自检命令，用事实回答"这轮办完没办完"。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { applyQuality, qualityDirective, runQuality, shouldRunQuality } from '../host/quality.js'
import { DEFAULT_CONFIG } from '../host/core.js'
import { cleanupAll, isolateHome, makeRepo } from './helpers.mjs'

before(isolateHome)
after(cleanupAll)

describe('runQuality', () => {
  test('an empty command is off, not a failure', async () => {
    const { root } = await makeRepo()
    const result = await runQuality(root, { command: '' })
    assert.equal(result.ran, false)
    assert.equal(result.ok, true)
    assert.equal(result.reason, 'no-command')
  })

  test('a failing command is a fact, not a guess', async () => {
    const { root } = await makeRepo()
    // 用脚本文件而不是 -e：cmd /c 会把命令里的引号再剥一层。
    await fs.writeFile(path.join(root, 'fail.js'), "console.log('boom')\nprocess.exitCode = 3\n")
    const result = await runQuality(root, { command: 'node fail.js' })
    assert.equal(result.ran, true)
    assert.equal(result.ok, false)
    assert.equal(result.exitCode, 3)
    assert.match(result.tail, /boom/)
  })

  test('a passing command reports ok and keeps its output', async () => {
    const { root } = await makeRepo()
    await fs.writeFile(path.join(root, 'ok.js'), "console.log('ok42')\n")
    const result = await runQuality(root, { command: 'node ok.js' })
    assert.equal(result.ok, true)
    assert.equal(result.exitCode, 0)
    assert.match(result.tail, /ok42/)
  })

  test('the default config keeps the check off (opt-in)', () => {
    assert.equal(DEFAULT_CONFIG.qualityCommand, '')
    assert.equal(DEFAULT_CONFIG.qualityTimeoutMs, 300000)
    assert.equal(DEFAULT_CONFIG.qualityOnlyWhenTask, true)
  })
})

describe('shouldRunQuality', () => {
  test('no command means no check, whatever the task state', () => {
    assert.equal(shouldRunQuality({ qualityCommand: '' }, { id: 't-1' }), false)
    assert.equal(shouldRunQuality({}, null), false)
    assert.equal(shouldRunQuality({ qualityCommand: '   ' }, { id: 't-1' }), false)
  })

  test('the default runs only inside a task', () => {
    assert.equal(shouldRunQuality({ qualityCommand: 'npm test' }, null), false)
    assert.equal(shouldRunQuality({ qualityCommand: 'npm test' }, { id: 't-1' }), true)
    assert.equal(shouldRunQuality({ qualityCommand: 'npm test', qualityOnlyWhenTask: true }, null), false)
  })

  test('qualityOnlyWhenTask=false restores the every-turn check', () => {
    assert.equal(shouldRunQuality({ qualityCommand: 'npm test', qualityOnlyWhenTask: false }, null), true)
    assert.equal(shouldRunQuality({ qualityCommand: 'npm test', qualityOnlyWhenTask: false }, { id: 't-1' }), true)
  })
})

describe('applyQuality / qualityDirective', () => {
  const base = { unfulfilled: false, why: 'fulfilled', forceContinue: false, distill: false }

  test('a red check outranks the heuristics and forces a continuation', () => {
    const merged = applyQuality(base, { ran: true, ok: false, command: 'npm test', exitCode: 1, tail: '3 failed' })
    assert.equal(merged.unfulfilled, true)
    assert.equal(merged.forceContinue, true)
    assert.equal(merged.why, 'quality-failed')
    assert.equal(merged.quality.exitCode, 1)
  })

  test('a green check or no check changes nothing', () => {
    assert.deepEqual(applyQuality(base, { ran: true, ok: true }), base)
    assert.deepEqual(applyQuality(base, { ran: false, ok: true }), base)
    assert.deepEqual(applyQuality(base, null), base)
  })

  test('the directive carries the command, the exit code and the tail', () => {
    const text = qualityDirective({ ran: true, ok: false, command: 'npm test', exitCode: 1, durationMs: 12, tail: '3 tests failed' })
    assert.match(text, /npm test/)
    assert.match(text, /退出码 1/)
    assert.match(text, /3 tests failed/)
    assert.equal(qualityDirective({ ran: true, ok: true }), '')
    assert.equal(qualityDirective(null), '')
  })
})
