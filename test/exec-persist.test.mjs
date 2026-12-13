import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  extractState,
  psQuote,
  resetShellState,
  runProgram,
  shellState,
  wrapPowerShell,
} from '../host/exec.js'

test('psQuote 把单引号转义成两个', () => {
  assert.equal(psQuote("it's"), "'it''s'")
  assert.equal(psQuote('C:\\a b'), "'C:\\a b'")
})

test('wrapPowerShell：先快照环境再回放，最后打一行状态 JSON', () => {
  const wrapped = wrapPowerShell('Write-Output hi', { state: { cwd: 'C:\\work', env: { FOO: 'bar' } }, marker: '###M###' })
  const before = wrapped.indexOf('$__pdshBefore = @{}')
  const cd = wrapped.indexOf('Set-Location -LiteralPath')
  const env = wrapped.indexOf("$env:FOO = 'bar'")
  const body = wrapped.indexOf('Write-Output hi')
  const snapshotAfter = wrapped.indexOf('$__pdshAfter = @{}')
  assert.ok(before >= 0 && cd > before, '先快照、再回放目录')
  assert.ok(env > cd && body > env, '目录之后回放环境变量，再跑用户代码')
  assert.ok(snapshotAfter > body, '用户代码跑完再快照')
  assert.match(wrapped, /ConvertTo-Json -Compress/)
  assert.match(wrapped, /Write-Output '###M###'/)
})

test('extractState：剥掉状态行，只留用户输出', () => {
  const stdout = 'hello\n###M###\n{"cwd":"C:\\\\work","env":{"FOO":"bar"}}\n'
  const { stdout: clean, next } = extractState(stdout, '###M###')
  assert.equal(clean, 'hello\n')
  assert.equal(next.cwd, 'C:\\work')
  assert.deepEqual(next.env, { FOO: 'bar' })
})

test('extractState：没有状态行时保持原样、不猜状态', () => {
  const { stdout, next } = extractState('just output', '###M###')
  assert.equal(stdout, 'just output')
  assert.equal(next, null)
})

test('extractState：状态行坏掉（不是 JSON）也不炸', () => {
  const { stdout, next } = extractState('out\n###M###\nnot json\n', '###M###')
  assert.equal(stdout, 'out\n')
  assert.equal(next, null)
})

test('persist：跨调用保留 cd 与改过的环境变量', async () => {
  const key = `t-${Math.random().toString(36).slice(2)}`
  resetShellState(key)
  try {
    const first = await runProgram({
      shell: 'pwsh',
      code: "$env:PDSH_PROBE = 'kept'; Write-Output 'set'",
      cwd: process.cwd(),
      key,
    })
    if (first.error) {
      // 没装 PowerShell 的机器上跳过（CI 常见），但要明确说出来而不是假绿。
      test.skip?.('pwsh 不可用，跳过持久 shell 断言')
      return
    }
    assert.equal(first.code, 0)
    assert.match(first.stdout, /set/)
    assert.doesNotMatch(first.stdout, /PDSH-STATE/, '状态行不泄漏给调用方')
    const state = shellState(key)
    assert.equal(state.env.PDSH_PROBE, 'kept', '改过的环境变量被记住')

    const second = await runProgram({ shell: 'pwsh', code: 'Write-Output $env:PDSH_PROBE', key })
    assert.match(second.stdout, /kept/, '下一次调用仍能看到')

    resetShellState(key)
    assert.equal(shellState(key), undefined, 'reset 之后状态清空')
    const third = await runProgram({ shell: 'pwsh', code: 'Write-Output ("[" + $env:PDSH_PROBE + "]")', key })
    assert.match(third.stdout, /\[\]/, '清空后变量不再存在')
  } finally {
    resetShellState(key)
  }
})

test('persist：cd 到别处后下一次仍在那个目录', async () => {
  const key = `c-${Math.random().toString(36).slice(2)}`
  resetShellState(key)
  try {
    const target = process.env.TEMP ?? process.env.TMP ?? process.cwd()
    const first = await runProgram({ shell: 'pwsh', code: `Set-Location -LiteralPath ${psQuote(target)}; Write-Output 'moved'`, key })
    if (first.error) return
    assert.equal(first.code, 0)
    const second = await runProgram({ shell: 'pwsh', code: 'Write-Output (Get-Location).Path', key })
    assert.equal(second.stdout.trim().toLowerCase(), String(target).toLowerCase())
  } finally {
    resetShellState(key)
  }
})

test('不给 key 就是一次性执行：状态不跨调用', async () => {
  const result = await runProgram({ shell: 'pwsh', code: "$env:PDSH_LEAK = 'x'; Write-Output 'once'" })
  if (result.error) return
  assert.doesNotMatch(result.stdout, /PDSH-STATE/)
  const again = await runProgram({ shell: 'pwsh', code: 'Write-Output ("[" + $env:PDSH_LEAK + "]")' })
  assert.match(again.stdout, /\[\]/)
})

test('persist：中文目录名原样带回，不被系统代码页糊掉', async () => {
  const key = `cn-${Math.random().toString(36).slice(2)}`
  resetShellState(key)
  const dir = path.join(process.env.TEMP ?? process.env.TMP ?? process.cwd(), 'pdsh 中文 目录探针')
  try {
    mkdirSync(dir, { recursive: true })
    const first = await runProgram({ shell: 'pwsh', code: `Set-Location -LiteralPath ${psQuote(dir)}; Write-Output 'moved'`, key })
    if (first.error) return
    assert.equal(first.code, 0)
    assert.equal(shellState(key)?.cwd, dir, '状态里的 cwd 是原文，不是乱码')
    const second = await runProgram({ shell: 'pwsh', code: 'Write-Output (Get-Location).Path', key })
    assert.equal(second.stdout.trim().toLowerCase(), dir.toLowerCase())
  } finally {
    resetShellState(key)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('记住的目录被删掉之后自愈：不把之后每次调用都拖死', async () => {
  const key = `gone-${Math.random().toString(36).slice(2)}`
  resetShellState(key)
  const dir = path.join(process.env.TEMP ?? process.env.TMP ?? process.cwd(), 'pdsh-gone-probe')
  try {
    mkdirSync(dir, { recursive: true })
    const first = await runProgram({ shell: 'pwsh', code: `Set-Location -LiteralPath ${psQuote(dir)}; Write-Output 'moved'`, key })
    if (first.error) return
    rmSync(dir, { recursive: true, force: true })
    const second = await runProgram({ shell: 'pwsh', code: 'Write-Output "alive"', key, cwd: process.cwd() })
    assert.equal(second.error, null, '不该因为记着的目录没了就 ENOENT')
    assert.match(second.stdout, /alive/)
  } finally {
    resetShellState(key)
  }
})
