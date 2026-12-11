import assert from 'node:assert/strict'
import test from 'node:test'
import { pushWithRetry, syncStatus } from '../host/sync.js'

const ok = (stdout) => ({ ok: true, stdout, stderr: '' })
const bad = (stderr) => ({ ok: false, stdout: '', stderr })

function fakeRun(answers) {
  const calls = []
  const run = async (root, ...args) => {
    const key = args.join(' ')
    calls.push({ root, key })
    for (const [match, reply] of answers) if (key.includes(match)) return typeof reply === 'function' ? reply(calls) : reply
    return bad('unexpected: ' + key)
  }
  return { run, calls }
}

test('syncStatus: 有上游且一致时 synced', async () => {
  const { run } = fakeRun([
    ['rev-parse --short HEAD', ok('abc1234\n')],
    ['--symbolic-full-name', ok('origin/main\n')],
    ['rev-list', ok('0\t0\n')],
  ])
  const status = await syncStatus('/repo', { run })
  assert.equal(status.ok, true)
  assert.equal(status.head, 'abc1234')
  assert.equal(status.upstream, 'origin/main')
  assert.equal(status.ahead, 0)
  assert.equal(status.behind, 0)
  assert.equal(status.synced, true)
})

test('syncStatus: 领先/落后如实报出，不等号判不同步', async () => {
  const { run } = fakeRun([
    ['rev-parse --short HEAD', ok('abc1234\n')],
    ['--symbolic-full-name', ok('origin/main\n')],
    ['rev-list', ok('2\t3\n')],
  ])
  const status = await syncStatus('/repo', { run })
  assert.equal(status.behind, 2)
  assert.equal(status.ahead, 3)
  assert.equal(status.synced, false)
})

test('syncStatus: 没有上游不报错，说明原因', async () => {
  const { run } = fakeRun([
    ['rev-parse --short HEAD', ok('abc1234\n')],
    ['--symbolic-full-name', bad('fatal: no upstream')],
  ])
  const status = await syncStatus('/repo', { run })
  assert.equal(status.ok, true)
  assert.equal(status.reason, 'no-upstream')
  assert.equal(status.upstream, null)
  assert.equal(status.synced, false)
})

test('syncStatus: 不是 git 仓库时 ok:false', async () => {
  const { run } = fakeRun([['rev-parse --short HEAD', bad('not a repo')]])
  const status = await syncStatus('/repo', { run })
  assert.equal(status.ok, false)
  assert.equal(status.reason, 'not-a-git-repo')
})

test('pushWithRetry: 第一次成功只调一次', async () => {
  let n = 0
  const { run, calls } = fakeRun([['push', () => (++n === 1 ? ok('') : bad('should not retry'))]])
  const sleeps = []
  const result = await pushWithRetry('/repo', { run, sleep: async (ms) => sleeps.push(ms) })
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 1)
  assert.equal(sleeps.length, 0)
  assert.equal(calls.length, 1)
})

test('pushWithRetry: 失败后按 1×、2× 退避重试并成功', async () => {
  let n = 0
  const { run } = fakeRun([['push', () => (++n < 3 ? bad('Recv failure: Connection was reset') : ok(''))]])
  const sleeps = []
  const result = await pushWithRetry('/repo', { run, baseDelayMs: 1000, sleep: async (ms) => sleeps.push(ms) })
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 3)
  assert.deepEqual(sleeps, [1000, 2000])
  assert.equal(result.tried[0].error, 'Recv failure: Connection was reset')
})

test('pushWithRetry: 用尽次数后 ok:false 并留每次的错误', async () => {
  const { run, calls } = fakeRun([['push', bad('Could not connect to server')]])
  const result = await pushWithRetry('/repo', { run, attempts: 9, sleep: async () => {} })
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 5) // 上限夹到 5
  assert.equal(calls.length, 5)
  assert.equal(result.tried.length, 5)
  assert.equal(result.reason, 'Could not connect to server')
})
