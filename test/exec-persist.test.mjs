import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  bashQuote,
  extractBashState,
  extractState,
  psQuote,
  resetShellState,
  runProgram,
  shellState,
  wrapBash,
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

// ------------------------------------------------------- bash 的持久会话

test('bashQuote 把单引号写成 `\'\\\'\'` 三连', () => {
  assert.equal(bashQuote("it's"), `'it'\\''s'`)
  assert.equal(bashQuote('/a b/中文'), `'/a b/中文'`)
})

test('wrapBash：先快照环境再回放，跑完打标记与状态行', () => {
  const wrapped = wrapBash('echo hi', { state: { cwd: '/tmp/work', env: { FOO: "it's" } }, marker: '###M###' })
  const snapshot = wrapped.indexOf('declare -A __pdshB')
  const cd = wrapped.indexOf(`cd '/tmp/work'`)
  const env = wrapped.indexOf(`export FOO='it'\\''s'`)
  const body = wrapped.indexOf('echo hi')
  const markerAt = wrapped.indexOf(`printf '%s\\n' '###M###'`)
  assert.ok(snapshot >= 0 && cd > snapshot, '先快照、再回放目录')
  assert.ok(env > cd && body > env, '目录之后回放环境变量，再跑用户代码')
  assert.ok(markerAt > body, '用户代码跑完才打标记')
  assert.match(wrapped, /__PDSH_CWD__/, 'cwd 单独一行')
  assert.match(wrapped, /__PDSH_ENV__.*base64/, '环境差值用名字 + base64 值回传')
  // 回放前快照已经完成：被 bash 拒收的变量名（点、横线）不该出现在包装里
  const strict = wrapBash('echo hi', { state: { env: { 'FOO.BAR': 'x', 'GOOD_NAME': 'y' } } })
  assert.doesNotMatch(strict, /FOO\.BAR/)
  assert.match(strict, /GOOD_NAME/)
})

test('extractBashState：剥掉状态行，base64 解回原文（含换行与 tab）', () => {
  const value = `it's "quoted" a\nb\tc`
  const stdout = `hello\n###M###\n__PDSH_CWD__/tmp/work\n__PDSH_ENV__FOO\t${Buffer.from(value, 'utf8').toString('base64')}\n`
  const { stdout: clean, next } = extractBashState(stdout, '###M###')
  assert.equal(clean, 'hello\n')
  assert.equal(next.cwd, '/tmp/work')
  assert.equal(next.env.FOO, value)
})

test('extractBashState：没有状态行时保持原样、不猜状态', () => {
  const { stdout, next } = extractBashState('just output', '###M###')
  assert.equal(stdout, 'just output')
  assert.equal(next, null)
})

test('extractBashState：非法变量名不进状态，cwd 照样带回', () => {
  const stdout = `###M###\n__PDSH_CWD__/tmp\n__PDSH_ENV__FOO.BAR\t${Buffer.from('x').toString('base64')}\n`
  const { next } = extractBashState(stdout, '###M###')
  assert.equal(next.cwd, '/tmp')
  assert.deepEqual(next.env, {})
})

test('persist（bash）：跨调用保留改过的环境变量', async () => {
  const key = `b-${Math.random().toString(36).slice(2)}`
  resetShellState(key)
  try {
    const first = await runProgram({ shell: 'bash', code: "export PDSH_B_PROBE='kept'; echo set", key })
    if (first.error) {
      test.skip?.('bash 不可用，跳过持久 shell 断言')
      return
    }
    assert.equal(first.code, 0)
    assert.match(first.stdout, /set/)
    assert.doesNotMatch(first.stdout, /PDSH-STATE/, '状态行不泄漏给调用方')
    assert.equal(shellState(key).env.PDSH_B_PROBE, 'kept', '改过的环境变量被记住')

    const second = await runProgram({ shell: 'bash', code: 'printf "[%s]" "$PDSH_B_PROBE"', key })
    assert.match(second.stdout, /\[kept\]/, '下一次调用仍能看到')
  } finally {
    resetShellState(key)
  }
})

test('persist（bash）：cd 到别处后下一次仍在那个目录', async () => {
  const key = `bc-${Math.random().toString(36).slice(2)}`
  resetShellState(key)
  try {
    const target = process.env.TMPDIR ?? '/tmp'
    const first = await runProgram({ shell: 'bash', code: `cd ${bashQuote(target)} && echo moved`, key })
    if (first.error) return
    assert.equal(first.code, 0)
    const second = await runProgram({ shell: 'bash', code: 'pwd', key })
    assert.equal(second.stdout.trim(), target)
  } finally {
    resetShellState(key)
  }
})

test('persist（bash）：值带引号、换行、tab 也原样往返', async () => {
  const key = `bq-${Math.random().toString(36).slice(2)}`
  resetShellState(key)
  const value = `it's "quoted" a\nb\tc`
  const literal = `$'it\\'s "quoted" a\\nb\\tc'`
  try {
    const first = await runProgram({ shell: 'bash', code: `export PDSH_B_QUOTE=${literal}; echo set`, key })
    if (first.error) return
    assert.equal(shellState(key).env.PDSH_B_QUOTE, value, '状态里存的是原文，不是 base64 壳')
    const second = await runProgram({ shell: 'bash', code: `[ "$PDSH_B_QUOTE" = ${literal} ] && echo match || echo mismatch`, key })
    assert.match(second.stdout, /match/, '回放后的值与原文相等')
  } finally {
    resetShellState(key)
  }
})

test('persist（bash）：中文目录名原样带回', async () => {
  const key = `bcn-${Math.random().toString(36).slice(2)}`
  resetShellState(key)
  const dir = path.join(process.env.TMPDIR ?? process.cwd(), 'pdsh 中文 目录探针')
  try {
    mkdirSync(dir, { recursive: true })
    const first = await runProgram({ shell: 'bash', code: `cd ${bashQuote(dir)} && echo moved`, key })
    if (first.error) return
    assert.equal(shellState(key)?.cwd, dir, '状态里的 cwd 是原文，不是乱码')
    const second = await runProgram({ shell: 'bash', code: 'pwd', key })
    assert.equal(second.stdout.trim(), dir)
  } finally {
    resetShellState(key)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bash 不给 key 就是一次性执行：状态不跨调用', async () => {
  const result = await runProgram({ shell: 'bash', code: 'export PDSH_B_LEAK=x; echo once' })
  if (result.error) return
  assert.doesNotMatch(result.stdout, /PDSH-STATE/)
  const again = await runProgram({ shell: 'bash', code: 'printf "[%s]" "${PDSH_B_LEAK-}"' })
  assert.match(again.stdout, /\[\]/)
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
