import assert from 'node:assert/strict'
import test from 'node:test'
import { MAX_CAPTURE, SHELL_NAMES, encodePowerShell, formatExec, runProgram, truncate } from '../host/exec.js'

test('PowerShell 命令按 UTF-16LE base64 编码，中文与换行都不丢', () => {
  const code = "Write-Output '中文'\nWrite-Output 'second'"
  const decoded = Buffer.from(encodePowerShell(code), 'base64').toString('utf16le')
  assert.equal(decoded, code)
})

test('截断只在超限时发生，并如实报告总量', () => {
  assert.deepEqual(truncate('abc', 10), { text: 'abc', truncated: false, total: 3 })
  const cut = truncate('abcdef', 3)
  assert.equal(cut.text, 'abc')
  assert.equal(cut.truncated, true)
  assert.equal(cut.total, 6)
})

test('结果首行是 exit/耗时/解释器，空 stdout 显式写 (空)', () => {
  const text = formatExec({ shell: 'pwsh', code: 0, stdout: '', stderr: '', durationMs: 12, timedOut: false })
  assert.match(text, /^exit 0 · 12ms · pwsh\n--- stdout ---\n\(空\)$/)
})

test('stderr 只在非空时出现，超时与执行失败都留痕', () => {
  const withErr = formatExec({ shell: 'node', code: 1, stdout: 'out', stderr: 'boom', durationMs: 5, timedOut: false })
  assert.match(withErr, /--- stderr ---\nboom/)
  const timedOut = formatExec({ shell: 'pwsh', code: null, stdout: '', stderr: '', durationMs: 1, timedOut: true, timeoutMs: 1000 })
  assert.match(timedOut, /\[超时 1000ms：进程已结束\]/)
  const failed = formatExec({ shell: 'pwsh', code: null, stdout: '', stderr: '', durationMs: 0, timedOut: false, error: 'ENOENT' })
  assert.match(failed, /\[执行失败：ENOENT\]/)
})

test('超过上限的输出标出截断，而不是静默丢字符', () => {
  const text = formatExec({ shell: 'pwsh', code: 0, stdout: 'x'.repeat(MAX_CAPTURE + 10), stderr: '', durationMs: 1, timedOut: false })
  assert.match(text, /\[已截断：每个流只保留前 200000 字符/)
})

test('空代码与未知 shell 直接报错，不启动进程', async () => {
  const blank = await runProgram({ shell: 'node', code: '   ' })
  assert.match(blank.error, /code 为空/)
  const unknown = await runProgram({ shell: 'ruby', code: 'puts 1' })
  assert.match(unknown.error, /不支持的 shell: ruby/)
  assert.deepEqual(SHELL_NAMES, ['pwsh', 'powershell', 'node', 'python'])
})

test('真的跑一次 node：拿到 stdout 与退出码', async () => {
  const result = await runProgram({ shell: 'node', code: "process.stdout.write('ok')" })
  assert.equal(result.error, null)
  assert.equal(result.code, 0)
  assert.equal(result.stdout, 'ok')
  assert.match(formatExec(result), /^exit 0 · \d+ms · node\n--- stdout ---\nok$/)
})

test('非零退出码如实返回，不抛异常', async () => {
  const result = await runProgram({ shell: 'node', code: 'process.exit(3)' })
  assert.equal(result.code, 3)
})
