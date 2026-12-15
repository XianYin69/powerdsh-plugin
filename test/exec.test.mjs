import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_SHELL,
  DEFAULT_TIMEOUT,
  MAX_CAPTURE,
  MAX_TIMEOUT,
  MIN_TIMEOUT,
  PS_PRELUDE,
  SHELLS,
  SHELL_NAMES,
  cleanNoise,
  clampTimeout,
  encodePowerShell,
  formatExec,
  runProgram,
  stripPreludeEcho,
  truncate,
} from '../host/exec.js'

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

test('clampTimeout：正常值原样，0/负数/NaN 回落默认，超界收敛且如实标调整', () => {
  assert.deepEqual(clampTimeout(5000), { timeoutMs: 5000, adjusted: false })
  assert.deepEqual(clampTimeout(undefined), { timeoutMs: DEFAULT_TIMEOUT, adjusted: false })
  assert.deepEqual(clampTimeout(0), { timeoutMs: DEFAULT_TIMEOUT, adjusted: false })
  assert.deepEqual(clampTimeout(-100), { timeoutMs: DEFAULT_TIMEOUT, adjusted: false })
  assert.deepEqual(clampTimeout(NaN), { timeoutMs: DEFAULT_TIMEOUT, adjusted: false })
  assert.deepEqual(clampTimeout(1), { timeoutMs: MIN_TIMEOUT, adjusted: true })
  assert.deepEqual(clampTimeout(1e9), { timeoutMs: MAX_TIMEOUT, adjusted: true })
})

test('formatExec 标出被调整的超时参数，不静默改值', () => {
  const text = formatExec({
    shell: 'bash',
    code: null,
    stdout: '',
    stderr: '',
    durationMs: 1,
    timedOut: false,
    timeoutMs: MAX_TIMEOUT,
    adjustedTimeout: true,
    requestedTimeoutMs: 1e9,
  })
  assert.match(text, new RegExp(`超时参数 1000000000ms 超出 ${MIN_TIMEOUT}–${MAX_TIMEOUT}ms，已按 ${MAX_TIMEOUT}ms 执行`))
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
  assert.deepEqual(SHELL_NAMES, ['pwsh', 'powershell', 'bash', 'sh', 'node', 'python'])
})

test('默认解释器按平台选：Windows 是 pwsh，其余是 bash', () => {
  assert.equal(DEFAULT_SHELL, process.platform === 'win32' ? 'pwsh' : 'bash')
})

test('bash/sh 走 argv 直传 -c，代码原样透传不做转义', () => {
  const bash = SHELLS.bash("echo '多行\n引号'")
  assert.equal(bash.command, 'bash')
  assert.deepEqual(bash.args.slice(0, 3), ['--noprofile', '--norc', '-c'])
  assert.equal(bash.args.at(-1), "echo '多行\n引号'")
  assert.deepEqual(SHELLS.sh('echo hi'), { command: 'sh', args: ['-c', 'echo hi'] })
})

test('不传 shell 就用平台默认解释器', async () => {
  const result = await runProgram({
    code: process.platform === 'win32' ? 'Write-Output default-ok' : 'echo default-ok',
  })
  if (result.error) return // 默认解释器缺席的机器上不假绿也不假红
  assert.equal(result.error, null)
  assert.match(result.stdout, /default-ok/)
})

test('bash 真的跑一次：中文、单引号、多行都原样执行', async () => {
  const result = await runProgram({
    shell: 'bash',
    code: "printf '%s' '中文 ✓ it'\\''s'\necho\nprintf '%s' \"第二个参数\"",
  })
  if (result.error) return // 没装 bash 的机器（Windows CI 常见）上不假绿也不假红
  assert.equal(result.code, 0)
  assert.match(result.stdout, /中文 ✓ it's/)
  assert.match(result.stdout, /第二个参数/)
})

test('sh：POSIX 一次性执行', async () => {
  const result = await runProgram({ shell: 'sh', code: 'echo posix-ok' })
  if (result.error) return
  assert.equal(result.code, 0)
  assert.match(result.stdout, /posix-ok/)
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

test('cleanNoise 去掉 ANSI 颜色与 PowerShell 的 CLIXML 信封', () => {
  assert.equal(cleanNoise('\u001b[31;1mboom\u001b[0m\n'), 'boom\n')
  const clixml =
    '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
    '<Obj S="progress"><MS><I64 N="SourceId">1</I64></MS></Obj>' +
    '<S S="Error">boom_x000D__x000A_</S></Objs>'
  const cleaned = cleanNoise(clixml)
  assert.equal(cleaned.trim(), 'boom')
  assert.doesNotMatch(cleaned, /CLIXML|<Objs/)
  assert.equal(cleanNoise('plain'), 'plain')
})

test('python 钉 UTF-8：中文与 ✓ 不再 UnicodeEncodeError', async () => {
  const result = await runProgram({ shell: 'python', code: 'print("中文测试 ✓")' })
  if (result.error) return // 没装 python 的机器上不假绿也不假红
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /中文测试 ✓/)
})

test('chunk 边界不劈坏多字节字符：StringDecoder 而不是逐块 toString', async () => {
  const result = await runProgram({ shell: 'node', code: 'process.stdout.write("中".repeat(120000))' })
  assert.equal(result.code, 0)
  assert.equal(result.stdout.length, 120000)
  assert.equal([...result.stdout].filter((char) => char === '\uFFFD').length, 0, '接缝处不该出现替换字符')
})

test('cwd 不存在时说人话，而不是假装解释器没装', async () => {
  const result = await runProgram({ shell: 'pwsh', code: 'Write-Output hi', cwd: 'C:/definitely/not/here/pdsh' })
  assert.match(result.error, /工作目录不存在/)
  assert.doesNotMatch(result.error, /ENOENT/)
})

test('PowerShell 前置钉住 UTF-8，并且关掉进度流', () => {
  assert.match(PS_PRELUDE, /\[Console\]::OutputEncoding/)
  assert.match(PS_PRELUDE, /\$OutputEncoding/)
  assert.match(PS_PRELUDE, /\$ProgressPreference/)
  const definition = SHELLS.pwsh('Write-Output hi')
  const decoded = Buffer.from(definition.args.at(-1), 'base64').toString('utf16le')
  assert.match(decoded, /\[Console\]::OutputEncoding/, '前置真的进了 -EncodedCommand')
  assert.ok(definition.args.includes('-OutputFormat'), '没有 -OutputFormat Text 时错误流会被 CLIXML 包起来')
  assert.equal(definition.args[definition.args.indexOf('-OutputFormat') + 1], 'Text')
})

test('5.1 走 -Command：-EncodedCommand 会把错误流包成 CLIXML', () => {
  const definition = SHELLS.powershell('Write-Output hi')
  assert.ok(definition.args.includes('-Command'), '5.1 必须走 -Command')
  assert.ok(!definition.args.includes('-EncodedCommand'))
  assert.match(definition.args.at(-1), /\[Console\]::OutputEncoding/, '前置也带上了')
})

test('stripPreludeEcho 抠掉 5.1 回显的脚本正文，包括被折行切断的接缝', () => {
  const prelude = '$aaa = 1; try { $b = 2 } catch { }'
  const echo = '$aaa = 1; try { $b = 2 } catch { }\nboom : real error'
  assert.equal(stripPreludeEcho(echo, prelude), '\nboom : real error')
  // 折行把 try 切成 tr / y
  const wrapped = '$aaa = 1; tr\ny { $b = 2 } catch { }\nboom'
  assert.equal(stripPreludeEcho(wrapped, prelude), '\nboom')
  assert.equal(stripPreludeEcho('no prelude here', prelude), 'no prelude here')
})
