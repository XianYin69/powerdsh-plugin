/**
 * 直接执行：把代码原样交给解释器，拿回 stdout/stderr/退出码。
 *
 * 这里刻意不做 JSON 信封——结果就是人读的纯文本。宿主的工具管线只接受
 * 无损 JSON，而「无损」意味着不能有 undefined / Date / 类实例混进来；
 * 返回字符串是这条链路上最省事也最不会出错的形式。
 */
import { spawn } from 'node:child_process'

/** 每个流最多留这么多字符，超出截断并在结果里说明。 */
export const MAX_CAPTURE = 200_000
export const DEFAULT_TIMEOUT = 120_000

/** PowerShell 的 -EncodedCommand 要 UTF-16LE base64：绕开引号、换行、中文的转义地狱。 */
export function encodePowerShell(code) {
  return Buffer.from(String(code ?? ''), 'utf16le').toString('base64')
}

export const SHELLS = {
  pwsh: (code) => ({
    command: 'pwsh',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(code)],
  }),
  powershell: (code) => ({
    command: 'powershell',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(code)],
  }),
  node: (code) => ({ command: process.execPath, args: ['-e', String(code ?? '')] }),
  python: (code) => ({ command: 'python', args: ['-c', String(code ?? '')] }),
}

export const SHELL_NAMES = Object.keys(SHELLS)

/** 截断是显式契约：调用方必须能从结果里看出「少了东西」。 */
export function truncate(text, cap = MAX_CAPTURE) {
  const value = String(text ?? '')
  if (value.length <= cap) return { text: value, truncated: false, total: value.length }
  return { text: value.slice(0, cap), truncated: true, total: value.length }
}

/** 人读的纯文本结果，不是 JSON。 */
export function formatExec(result) {
  const code = result.code === null || result.code === undefined ? 'null' : result.code
  const out = truncate(result.stdout)
  const err = truncate(result.stderr)
  const lines = [`exit ${code} · ${result.durationMs}ms · ${result.shell}`, '--- stdout ---', out.text.replace(/\s+$/, '') || '(空)']
  if (err.text.trim()) lines.push('--- stderr ---', err.text.replace(/\s+$/, ''))
  if (out.truncated || err.truncated) lines.push(`[已截断：每个流只保留前 ${MAX_CAPTURE} 字符；要完整输出请重定向到文件再读]`)
  if (result.timedOut) lines.push(`[超时 ${result.timeoutMs}ms：进程已结束]`)
  if (result.error) lines.push(`[执行失败：${result.error}]`)
  return lines.join('\n')
}

function collect(child, state, timerMs, onDone) {
  const started = Date.now()
  const timer = setTimeout(() => {
    state.timedOut = true
    try {
      child.kill()
    } catch {
      /* already gone */
    }
  }, timerMs)
  const append = (chunk, key) => {
    if (state[key].length < MAX_CAPTURE) state[key] += chunk.toString()
  }
  child.stdout?.on('data', (chunk) => append(chunk, 'stdout'))
  child.stderr?.on('data', (chunk) => append(chunk, 'stderr'))
  child.on('error', (error) => {
    state.error = error?.message ?? String(error)
  })
  child.on('close', (code) => {
    clearTimeout(timer)
    state.code = code
    state.durationMs = Date.now() - started
    onDone(state)
  })
}

function spawnCollect(command, args, { cwd, timeoutMs, env, shell }) {
  return new Promise((resolve) => {
    const state = { shell, stdout: '', stderr: '', code: null, timedOut: false, error: null, durationMs: 0, timeoutMs }
    let child
    try {
      child = spawn(command, args, { cwd, env: env ?? process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ...state, error: error?.message ?? String(error) })
      return
    }
    collect(child, state, Math.max(500, Number(timeoutMs) || DEFAULT_TIMEOUT), resolve)
  })
}

/** 跑一条具体命令（git/tar/pwsh -v 之类），结果形状与 runProgram 一致。 */
export function runCommand(command, args = [], { cwd, timeoutMs = 30_000, env, label } = {}) {
  return spawnCollect(command, args, { cwd, timeoutMs, env, shell: label ?? command })
}

/**
 * 执行一段代码。pwsh 不在就退到 Windows PowerShell 5.1；两者都没有就如实报错。
 *
 * `key` 给了就是「有状态的会话」：上一次的当前目录与被改过的环境变量带到下一次
 * （PowerShell 用包装脚本回放，node/python 用 spawn 的 cwd/env 回放）。
 * 不给 key 就是一次性执行——测试与一次性探针走这条路，永远干净。
 */
export async function runProgram({ shell = 'pwsh', code, cwd, timeoutMs = DEFAULT_TIMEOUT, env, key } = {}) {
  const name = String(shell || 'pwsh')
  const blank = { shell: name, code: null, stdout: '', stderr: '', durationMs: 0, timedOut: false, timeoutMs }
  if (!SHELLS[name]) return { ...blank, error: `不支持的 shell: ${name}（可用：${SHELL_NAMES.join(' / ')}）` }
  if (!String(code ?? '').trim()) return { ...blank, error: 'code 为空' }

  const state = key ? shellState(key) : null
  const persistent = Boolean(key) && (name === 'pwsh' || name === 'powershell')
  const effectiveCwd = cwd ?? state?.cwd
  // PowerShell 的环境变量由包装脚本回放（spawn 环境里再塞一遍会让「变化」算不出来），
  // node / python 没有包装脚本，只能靠 spawn 的 env 带过去。
  const effectiveEnv =
    !persistent && state?.env && Object.keys(state.env).length ? { ...(env ?? process.env), ...state.env } : env
  const marker = persistent ? `###PDSH-STATE-${Math.random().toString(36).slice(2)}###` : ''
  const program = persistent ? wrapPowerShell(String(code ?? ''), { state, marker }) : String(code ?? '')

  const attempt = async (shellName) => {
    const definition = SHELLS[shellName](program)
    const raw = await spawnCollect(definition.command, definition.args, { cwd: effectiveCwd, timeoutMs, env: effectiveEnv, shell: shellName })
    if (!persistent) return raw
    const { stdout, next } = extractState(raw.stdout, marker)
    if (next && key) sessionState.set(key, next)
    return { ...raw, stdout }
  }

  const result = await attempt(name)
  if (result.error && name === 'pwsh' && /ENOENT/i.test(result.error)) {
    const fallback = await attempt('powershell')
    if (!fallback.error) return fallback
  }
  return result
}

// ------------------------------------------------------- 跨调用的会话状态

/** 会话 key → { cwd, env }。只记「被改过」的环境变量，不整份快照。 */
const sessionState = new Map()

export function shellState(key) {
  return key ? sessionState.get(key) : undefined
}

export function resetShellState(key) {
  if (key) sessionState.delete(key)
  else sessionState.clear()
}

/** PowerShell 单引号字符串：内部的 ' 要写成两个。 */
export function psQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`
}

/**
 * 包装 PowerShell 代码：先快照环境、再回放上次的目录与环境，跑用户代码，
 * 最后把「当前目录 + 变化过的环境变量」当一行 JSON 打出来。
 *
 * 快照放在回放**之前**：回放写进去的变量因此会被算作「改过」，下一轮继续带着走。
 */
export function wrapPowerShell(code, { state = null, marker = '###PDSH-STATE###' } = {}) {
  const lines = ['$__pdshBefore = @{}; Get-ChildItem env: | ForEach-Object { $__pdshBefore[$_.Name] = $_.Value }']
  if (state?.cwd) lines.push(`try { Set-Location -LiteralPath ${psQuote(state.cwd)} -ErrorAction Stop } catch { }`)
  for (const [name, value] of Object.entries(state?.env ?? {})) {
    if (!/^[A-Za-z_][\w.-]*$/.test(name)) continue
    lines.push(`$env:${name} = ${psQuote(value)}`)
  }
  lines.push(String(code ?? ''))
  lines.push(`Write-Output ${psQuote(marker)}`)
  lines.push('$__pdshAfter = @{}; Get-ChildItem env: | ForEach-Object { $__pdshAfter[$_.Name] = $_.Value }')
  lines.push('$__pdshChanged = @{}')
  lines.push('foreach ($__pdshKey in $__pdshAfter.Keys) { if (-not $__pdshBefore.ContainsKey($__pdshKey) -or $__pdshBefore[$__pdshKey] -ne $__pdshAfter[$__pdshKey]) { $__pdshChanged[$__pdshKey] = $__pdshAfter[$__pdshKey] } }')
  lines.push('Write-Output (ConvertTo-Json -Compress -Depth 4 @{ cwd = (Get-Location).Path; env = $__pdshChanged })')
  return lines.join('\n')
}

/**
 * 从 stdout 里剥出状态行。用户代码 `exit` 或输出被截断时拿不到状态——
 * 那就保持上一次的状态，不猜。
 */
export function extractState(stdout, marker) {
  const text = String(stdout ?? '')
  const at = text.lastIndexOf(marker)
  if (at === -1) return { stdout: text, next: null }
  const head = text.slice(0, at)
  const tail = text.slice(at + marker.length)
  const line = tail
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .pop()
  if (!line) return { stdout: head, next: null }
  try {
    const parsed = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object') return { stdout: head, next: null }
    const env = {}
    if (parsed.env && typeof parsed.env === 'object') {
      for (const [name, value] of Object.entries(parsed.env)) {
        if (typeof value === 'string') env[name] = value
      }
    }
    return { stdout: head, next: { cwd: typeof parsed.cwd === 'string' && parsed.cwd ? parsed.cwd : undefined, env } }
  } catch {
    return { stdout: head, next: null }
  }
}
