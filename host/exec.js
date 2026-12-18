/**
 * 直接执行：把代码原样交给解释器，拿回 stdout/stderr/退出码。
 *
 * 这里刻意不做 JSON 信封——结果就是人读的纯文本。宿主的工具管线只接受
 * 无损 JSON，而「无损」意味着不能有 undefined / Date / 类实例混进来；
 * 返回字符串是这条链路上最省事也最不会出错的形式。
 */
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

/** 每个流最多留这么多字符，超出截断并在结果里说明。 */
export const MAX_CAPTURE = 200_000
export const DEFAULT_TIMEOUT = 120_000
/** 单次命令超时的合法区间。太短没意义（spawn 本身就要几十毫秒），太长等于挂住不返回。 */
export const MIN_TIMEOUT = 500
/**
 * 上限钉在默认值上：调用方能把等待缩短，但不能把它拉长到挂住对话。
 * 真的需要跑更久的活，应该自带后台/重定向方案，而不是伸手要一个 10 分钟的静默。
 */
export const MAX_TIMEOUT = 120_000

/**
 * 把调用方给的 timeoutMs 收敛到 [MIN_TIMEOUT, MAX_TIMEOUT]。
 *
 * 旧代码 `Math.max(500, Number(v) || DEFAULT)` 有两个坑：传 0/负数/NaN 会静默
 * 回落到 120s（调用方以为自己设了 0 秒，实际等了两分钟）；传 1e9 会真的挂 11 天。
 * 这里一律显式归一并回传 adjusted，方便在结果里如实标出"你要的值被改成了多少"。
 */
export function clampTimeout(value, fallback = DEFAULT_TIMEOUT) {
  const raw = Number(value)
  const valid = Number.isFinite(raw) && raw > 0 ? raw : fallback
  const adjusted = Math.min(MAX_TIMEOUT, Math.max(MIN_TIMEOUT, valid))
  return { timeoutMs: Math.round(adjusted), adjusted: adjusted !== valid }
}

/**
 * PowerShell 前置：把控制台输出编码钉成 UTF-8。
 *
 * 不钉的话，`[Console]::OutputEncoding` 是系统代码页（中文 Windows 上是 936/GBK），
 * PowerShell 按 GBK 写 stdout、我们按 UTF-8 解码 —— 中文全是乱码，而且
 * `Get-Location` 回传的 cwd 也会被写成乱码，下一次调用 Set-Location 直接失败。
 * 顺带设 `[Console]::OutputEncoding` 还会把原生子进程的控制台代码页一起切到 65001。
 *
 * 刻意压成一行：Windows PowerShell 5.1 在报错时会把整个脚本内容回显进错误流，
 * 行数越少噪音越少（这些行还会被 cleanNoise 精确滤掉）。
 */
export const PS_PRELUDE = [
  '$__pdshUtf8 = New-Object System.Text.UTF8Encoding $false',
  'try { [Console]::OutputEncoding = $__pdshUtf8 } catch { }',
  'try { $OutputEncoding = $__pdshUtf8 } catch { }',
  // 进度条不是给模型看的，而且在 5.1 上会被序列化成 CLIXML 塞进 stderr。
  '$ProgressPreference = "SilentlyContinue"',
].join('; ')

/** PowerShell 的 -EncodedCommand 要 UTF-16LE base64：绕开引号、换行、中文的转义地狱。 */
export function encodePowerShell(code) {
  return Buffer.from(String(code ?? ''), 'utf16le').toString('base64')
}

/**
 * 两个 PowerShell 的启动参数不一样，是因为它们的错误流行为不同（实测）：
 *
 * - pwsh 7 + `-EncodedCommand`：stderr 是干净的 ANSI 文本，只有颜色码要剥。
 * - Windows PowerShell 5.1 + `-EncodedCommand`：**任何**错误流都会被包成
 *   `#< CLIXML ...>` 序列化 XML，而且会把整段脚本内容当错误行回显一遍。
 *   加 `-OutputFormat Text` 也没用。换 `-Command` 之后 CLIXML 完全消失。
 *
 * `-Command` 走 argv 直传（spawn 不经过 cmd.exe），实测多行、双引号、单引号、
 * 反引号、here-string、`%`/`!`/`&`/`|`/`;` 都原样执行，不需要额外转义。
 */
export const SHELLS = {
  pwsh: (code) => ({
    command: 'pwsh',
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-OutputFormat',
      'Text',
      '-EncodedCommand',
      encodePowerShell(`${PS_PRELUDE}\n${code}`),
    ],
  }),
  powershell: (code) => ({
    command: 'powershell',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', `${PS_PRELUDE}\n${code}`],
  }),
  // bash 是 Linux/macOS 的原生 shell：`-c` 走 argv 直传，多行、引号、中文都不用转义。
  // 非交互的 -c 本来就不读 rc 文件，--noprofile/--norc 是把 BASH_ENV 这类旁路也钉死。
  bash: (code) => ({ command: 'bash', args: ['--noprofile', '--norc', '-c', String(code ?? '')] }),
  // POSIX sh（Ubuntu 上是 dash）：一次性逃生通道，不做状态回放（dash 没有 bash 的扩展）。
  sh: (code) => ({ command: 'sh', args: ['-c', String(code ?? '')] }),
  // node/python 自己按 UTF-8 写；python 在中文 Windows 上默认按 GBK 写 stdout，
  // 不钉就会 UnicodeEncodeError（连 '✓' 都打不出来）。
  node: (code) => ({ command: process.execPath, args: ['-e', String(code ?? '')] }),
  python: (code) => ({ command: 'python', args: ['-X', 'utf8', '-c', String(code ?? '')] }),
}

export const SHELL_NAMES = Object.keys(SHELLS)

/**
 * 默认解释器按平台走：Windows 用 pwsh，其余用 bash。
 *
 * 固定默认 pwsh 的代价在 Linux/macOS 上是致命的：机器上没装 pwsh，`spawn pwsh ENOENT`
 * 又没有 POSIX 回退，pdsh_run 表现为「什么命令都跑不了」。原生 shell 在哪类机器上都
 * 装着（Windows 有 PowerShell 5.1 起步，Linux/macOS 有 bash）。
 */
/**
 * 默认解释器按平台走（纯函数）：override 非空时优先，win32 用 pwsh，其余 bash。
 *
 * 固定默认 pwsh 的代价在 Linux/macOS 上是致命的：机器上没装 pwsh，`spawn pwsh ENOENT`
 * 又没有 POSIX 回退，pdsh_run 表现为「什么命令都跑不了」。原生 shell 在哪类机器上都
 * 装着（Windows 有 PowerShell 5.1 起步，Linux/macOS 有 bash）。
 */
export function defaultShellFor(platform = process.platform, override = '') {
  const explicit = String(override ?? '').trim()
  if (explicit) return explicit
  return platform === 'win32' ? 'pwsh' : 'bash'
}

/** 旧常量名保留为别名：surface.js 的工具描述在模块加载时引用它。 */
export const DEFAULT_SHELL = defaultShellFor()

/**
 * python 解释器候选按平台排序（纯函数）：win32 先 `py` 启动器——`python.exe`
 * 在 Windows 上可能是 Microsoft Store 的占位假 python（执行只弹商店），
 * 排最后兜底；其余平台维持原序（Debian/Ubuntu 只有 `python3`）。
 */
export function pythonCandidatesFor(platform = process.platform) {
  return platform === 'win32' ? ['py', 'python3', 'python'] : ['python', 'py', 'python3']
}

/** 旧常量名保留为别名：按当前平台求值一次（运行期回退链用）。 */
export const PYTHON_CANDIDATES = pythonCandidatesFor()

// 模块级执行配置：默认解释器覆盖 + 子进程隔离/内存硬限。
const execConfig = {
  defaultShell: '',
  isolate: true,
  memoryMaxMb: 4096,
  memorySwapMaxMb: 0,
}

/**
 * 配置 pdsh_run 的执行策略（core.js 的 DEFAULT_CONFIG.exec* 键）。
 * 返回当前生效配置的副本，便于测试断言。
 */
export function configureExec({ defaultShell, isolate, memoryMaxMb, memorySwapMaxMb } = {}) {
  if (defaultShell !== undefined) execConfig.defaultShell = String(defaultShell ?? '').trim()
  if (isolate !== undefined) execConfig.isolate = Boolean(isolate)
  if (memoryMaxMb !== undefined) {
    const n = Number(memoryMaxMb)
    if (Number.isFinite(n) && n >= 0) execConfig.memoryMaxMb = n
  }
  if (memorySwapMaxMb !== undefined) {
    const n = Number(memorySwapMaxMb)
    if (Number.isFinite(n) && n >= 0) execConfig.memorySwapMaxMb = n
  }
  return { ...execConfig }
}

/** 当前生效的执行配置副本（测试/诊断用）。 */
export function execSettings() {
  return { ...execConfig }
}

/**
 * 纯函数：拼 systemd-run --scope 的参数。
 *
 * 为什么隔离：pdsh_run 的子进程默认继承 DSH 自己的 systemd scope
 * （app-deepseek-harness-<pid>.scope）。该 scope 的 OOMPolicy=stop，一旦内核 OOM
 * 杀掉其中任何一个进程，systemd 会把整个 scope 停掉——宿主 DSH 被连坐。
 * 把子进程放进独立的 run-*.scope，OOM 只影响它自己；MemoryMax 再把它的内存
 * 封顶，超限时由内核在它身上动手，而不是拖垮整台机器。
 */
export function isolationArgs(command, args = [], { memoryMaxMb = 0, memorySwapMaxMb = 0 } = {}) {
  const props = []
  const max = Number(memoryMaxMb)
  if (Number.isFinite(max) && max > 0) {
    props.push('-p', `MemoryMax=${Math.round(max)}M`)
    const swap = Number(memorySwapMaxMb)
    if (Number.isFinite(swap) && swap >= 0) props.push('-p', `MemorySwapMax=${Math.round(swap)}M`)
  }
  // systemd-run 会把 argv 里的 `$VAR` / `${...}` 当环境变量展开（实测 `$$` 是它的
  // 字面 `$` 转义）。不转义的话 `bash -c 'echo "$HOME"'` 会被 systemd 先吃掉一层，
  // wrapBash 里的 `${!__pdshA[@]}` 更是被展开成空串——状态回传直接断掉。
  const escapeDollars = (value) => String(value).replace(/\$/g, '$$$$')
  return ['--user', '--scope', ...props, '--quiet', '--', escapeDollars(command), ...args.map(escapeDollars)]
}

/** 平台/环境判定（纯函数）：只有 Linux 且有 user bus 才可能隔离。 */
export function isolationCandidate({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'linux') return false
  return Boolean(env?.XDG_RUNTIME_DIR || env?.DBUS_SESSION_BUS_ADDRESS)
}

let isolationProbe = null
/** 探测 systemd-run --user --scope 是否可用（一次，进程内缓存）。失败即 fail-open。 */
function isolationAvailable(env) {  if (!isolationCandidate({ env })) return Promise.resolve(false)
  if (!isolationProbe) {
    isolationProbe = new Promise((resolve) => {
      let done = false
      const finish = (ok) => {
        if (done) return
        done = true
        resolve(ok)
      }
      try {
        const probe = spawn('systemd-run', ['--user', '--scope', '--quiet', '--', 'true'], { stdio: 'ignore', env })
        probe.on('error', () => finish(false))
        probe.on('close', (code) => finish(code === 0))
        setTimeout(() => {
          try { probe.kill('SIGKILL') } catch { /* already gone */ }
          finish(false)
        }, 3000).unref?.()
      } catch {
        finish(false)
      }
    })
  }
  return isolationProbe
}

/** 测试用：清掉探测缓存。 */
export function resetIsolationProbe() {
  isolationProbe = null
}

/** 截断是显式契约：调用方必须能从结果里看出「少了东西」。 */
export function truncate(text, cap = MAX_CAPTURE) {
  const value = String(text ?? '')
  if (value.length <= cap) return { text: value, truncated: false, total: value.length }
  return { text: value.slice(0, cap), truncated: true, total: value.length }
}

/** 人读的纯文本结果，不是 JSON。 */
export function formatExec(result) {
  const code = result.code === null || result.code === undefined ? 'null' : result.code
  const out = truncate(cleanNoise(stripPreludeEcho(result.stdout)))
  const err = truncate(cleanNoise(stripPreludeEcho(result.stderr)))
  const lines = [`exit ${code} · ${result.durationMs}ms · ${result.shell}`, '--- stdout ---', out.text.replace(/\s+$/, '') || '(空)']
  if (err.text.trim()) lines.push('--- stderr ---', err.text.replace(/\s+$/, ''))
  if (out.truncated || err.truncated) lines.push(`[已截断：每个流只保留前 ${MAX_CAPTURE} 字符；要完整输出请重定向到文件再读]`)
  if (result.timedOut) lines.push(`[超时 ${result.timeoutMs}ms：进程已结束]`)
  // 被内核 OOM 杀掉时 node 给 code=null + signal=SIGKILL。这不是超时也不是代码错误，
  // 得说清楚是「内存硬限打中了」——否则看结果的人会以为命令凭空消失。
  if (!result.timedOut && result.signal === 'SIGKILL') {
    lines.push('[进程被 SIGKILL 终止（code=null）：可能是触及隔离 scope 的内存硬限（MemoryMax），或外部 kill]')
  }
  if (result.adjustedTimeout) {
    lines.push(`[超时参数 ${result.requestedTimeoutMs}ms 超出 ${MIN_TIMEOUT}–${MAX_TIMEOUT}ms，已按 ${result.timeoutMs}ms 执行]`)
  }
  if (result.error) lines.push(`[执行失败：${result.error}]`)
  return lines.join('\n')
}

/**
 * 抹掉 Windows PowerShell 5.1 在报错时回显的脚本正文里的 prelude 部分。
 *
 * 5.1 的错误消息形如 `<整段命令> : <错误>`，会把我们注入的 UTF-8 前置也印一遍，
 * 而且按终端宽度折行（接缝处甚至切断标识符，`try` 变成 `tr` + `y`）。
 * 所以不能按行匹配：先抹掉全部空白得到 squeezed 串并记录每个字符的原文下标，
 * 在 squeezed 里定位 prelude，再按区间从原文里删掉。**保留行尾真正的错误信息**。
 */
export function stripPreludeEcho(text, prelude = PS_PRELUDE) {
  const value = String(text ?? '')
  const needle = String(prelude ?? '').replace(/\s+/g, '')
  if (!needle) return value
  const index = [] // squeezed 第 i 个字符 → 原文下标
  let squeezed = ''
  for (let i = 0; i < value.length; i += 1) {
    if (!/\s/.test(value[i])) {
      squeezed += value[i]
      index.push(i)
    }
  }
  const at = squeezed.indexOf(needle)
  if (at === -1) return value
  const start = index[at]
  const end = index[at + needle.length - 1] + 1
  return value.slice(0, start) + value.slice(end)
}

/**
 * 去掉终端渲染噪音，模型不需要这些：
 * - ANSI 颜色/光标序列（pwsh 7 的 Write-Error 会带 `\u001b[31;1m`）
 * - PowerShell 的 `#< CLIXML ...>` 序列化错误流（`-OutputFormat Text` 已经避免，
 *   但 `powershell.exe -Command` 之类外部路径仍可能塞进来）
 */
export function cleanNoise(text) {
  let value = String(text ?? '')
  // eslint-disable-next-line no-control-regex
  value = value.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
  const clixml = value.indexOf('#< CLIXML')
  if (clixml !== -1) {
    const before = value.slice(0, clixml)
    const rest = value.slice(clixml)
    // CLIXML 里的 <S S="Error"> 才是正文；其余 <Obj>/<PR> 是进度对象，丢掉。
    const parts = [...rest.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((match) =>
      match[1]
        .replace(/_x000D__x000A_/g, '\n')
        .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
    )
    value = before + parts.join('\n')
  }
  return value
}

function collect(child, state, timerMs, onDone) {
  const started = Date.now()
  let done = false
  const finish = (code, signal = null) => {
    if (done) return
    done = true
    clearTimeout(timer)
    flush()
    state.code = code
    if (signal) state.signal = signal
    state.durationMs = Date.now() - started
    onDone(state)
  }
  const timer = setTimeout(() => {
    state.timedOut = true
    // 超时必须立刻返回：只 SIGTERM 再干等 close，子进程（或它的子孙）装死时
    // 会让整个工具调用永久挂住——这就是最像"DSH 把系统卡死"的一条路径。
    killTree(child)
    finish(null)
  }, timerMs)
  // 必须用 StringDecoder：多字节字符被 chunk 边界切断时，逐块 toString()
  // 会在接缝处留下 U+FFFD（实测 12 万汉字能出 10 个）。
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
  const append = (chunk, key) => {
    if (state[key].length >= MAX_CAPTURE) return
    state[key] += decoders[key].write(chunk)
  }
  const flush = () => {
    for (const key of ['stdout', 'stderr']) {
      const rest = decoders[key].end()
      if (rest && state[key].length < MAX_CAPTURE) state[key] += rest
    }
  }
  child.stdout?.on('data', (chunk) => append(chunk, 'stdout'))
  child.stderr?.on('data', (chunk) => append(chunk, 'stderr'))
  child.on('error', (error) => {
    state.error = error?.message ?? String(error)
  })
  child.on('close', (code, signal) => finish(code, signal))
}

/**
 * 超时要连子孙一起结束。Windows 上 `child.kill()` 只杀直接子进程，
 * `pwsh -c "npm test"` 里真正干活的 node 会活下来继续吃 CPU。
 */
function killTree(child) {
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
      return
    }
    // POSIX：detached 让子进程当组长，杀 -pid 就是杀整个进程组——包装脚本起的
    // npm/node 孙进程也在这组里，只 kill 直接子进程会把它们留下继续吃 CPU。
    // 先 TERM 给孙进程清理机会；忽略 TERM 的（trap '' TERM）200ms 后 KILL 兜底。
    // 这个定时器不能 unref：否则调用方一 resolve 就 process.exit，KILL 还没发。
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill()
    }
    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }, 200)
  } catch {
    /* already gone */
  }
}

/** cwd 不存在时 spawn 会报 ENOENT，看起来像「解释器没装」——先自己查清楚。 */
function cwdProblem(cwd) {
  if (!cwd) return null
  try {
    if (!statSync(cwd).isDirectory()) return `工作目录不是目录：${cwd}`
    return null
  } catch {
    return `工作目录不存在：${cwd}`
  }
}

function spawnCollect(command, args, { cwd, timeoutMs, env, shell, isolate = false }) {
  return new Promise((resolve) => {
    const clamped = clampTimeout(timeoutMs)
    const effectiveTimeout = clamped.timeoutMs
    const state = {
      shell,
      stdout: '',
      stderr: '',
      code: null,
      timedOut: false,
      error: null,
      durationMs: 0,
      timeoutMs: effectiveTimeout,
      adjustedTimeout: clamped.adjusted,
      requestedTimeoutMs: timeoutMs,
    }
    const problem = cwdProblem(cwd)
    if (problem) {
      resolve({ ...state, error: problem })
      return
    }
    const wrapped = isolate
      ? isolationArgs(command, args, { memoryMaxMb: execConfig.memoryMaxMb, memorySwapMaxMb: execConfig.memorySwapMaxMb })
      : null
    const realCommand = wrapped ? 'systemd-run' : command
    const realArgs = wrapped ?? args
    let child
    try {
      child = spawn(realCommand, realArgs, {
        cwd,
        env: env ?? process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX 下自己当组长：超时用 process.kill(-pid) 才能连孙进程一起收掉。
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      resolve({ ...state, error: error?.message ?? String(error) })
      return
    }
    collect(child, state, effectiveTimeout, resolve)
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
 * （PowerShell 与 bash 用包装脚本回放，node/python 用 spawn 的 cwd/env 回放）。
 * 不给 key 就是一次性执行——测试与一次性探针走这条路，永远干净。
 */
export async function runProgram({ shell, code, cwd, timeoutMs = DEFAULT_TIMEOUT, env, key } = {}) {
  const name = String(shell || defaultShellFor(process.platform, execConfig.defaultShell))
  const blank = { shell: name, code: null, stdout: '', stderr: '', durationMs: 0, timedOut: false, timeoutMs, adjustedTimeout: false }
  if (!SHELLS[name]) return { ...blank, error: `不支持的 shell: ${name}（可用：${SHELL_NAMES.join(' / ')}）` }
  if (!String(code ?? '').trim()) return { ...blank, error: 'code 为空' }

  const state = key ? shellState(key) : null
  const persistent = Boolean(key) && (name === 'pwsh' || name === 'powershell' || name === 'bash')
  // 上一次 cd 进去的目录可能已经被删了：这时死抱着它会让本会话之后每一次调用都失败。
  // 记住的 cwd 失效就丢掉它，退回调用方给的目录。
  let effectiveCwd = cwd ?? state?.cwd
  let droppedCwd = false
  if (!cwd && state?.cwd && cwdProblem(state.cwd)) {
    effectiveCwd = undefined
    droppedCwd = true
  }
  // PowerShell 的环境变量由包装脚本回放（spawn 环境里再塞一遍会让「变化」算不出来），
  // node / python 没有包装脚本，只能靠 spawn 的 env 带过去。
  const effectiveEnv =
    !persistent && state?.env && Object.keys(state.env).length ? { ...(env ?? process.env), ...state.env } : env
  const replay = droppedCwd ? { ...state, cwd: undefined } : state
  const marker = persistent ? `###PDSH-STATE-${Math.random().toString(36).slice(2)}###` : ''
  const wrap = name === 'bash' ? wrapBash : wrapPowerShell
  const program = persistent ? wrap(String(code ?? ''), { state: replay, marker }) : String(code ?? '')

  const attempt = async (shellName, command) => {
    const definition = SHELLS[shellName](program)
    // 隔离：能拿到 systemd user scope 就放进独立 scope（+内存硬限），
    // 拿不到（非 Linux / 无 user bus / 无 systemd）就照旧直接 spawn，fail-open。
    const isolate = execConfig.isolate && (await isolationAvailable(effectiveEnv ?? process.env))
    const raw = await spawnCollect(command ?? definition.command, definition.args, {
      cwd: effectiveCwd,
      timeoutMs,
      env: effectiveEnv,
      shell: shellName,
      isolate,
    })
    // systemd-run 找不到可执行文件时不抛 ENOENT，而是自己以 exit 1 + 这句 stderr 退出。
    // 归一回 ENOENT 形状，下面的解释器回退链（pwsh→powershell、python→py）才不会断。
    if (isolate && raw.code !== 0) {
      const hit = String(raw.stderr ?? '').match(/Failed to find executable [^:]+: No such file or directory/)
      if (hit) raw.error = `spawn ${command ?? definition.command} ENOENT（systemd-run: ${hit[0]}）`
    }
    if (!persistent) return raw
    const { stdout, next } = (name === 'bash' ? extractBashState : extractState)(raw.stdout, marker)
    if (next && key) sessionState.set(key, next)
    return { ...raw, stdout }
  }

  const missing = (result) => Boolean(result.error) && /ENOENT/i.test(result.error)
  const result = await attempt(name)
  if (missing(result)) {
    // pwsh 缺席是常见的（只有 Windows PowerShell 5.1 的机器），静默退一级。
    if (name === 'pwsh') {
      const fallback = await attempt('powershell')
      if (!fallback.error) return fallback
    }
    // python 也一样：有的安装只注册了 `py` 启动器。
    if (name === 'python') {
      for (const candidate of PYTHON_CANDIDATES) {
        if (candidate === 'python') continue
        const fallback = await attempt('python', candidate)
        if (!fallback.error) return fallback
      }
    }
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

/** bash 单引号字符串：内部的 ' 要写成 `'\''`（闭引号 + 转义引号 + 开引号）。 */
export function bashQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`
}

/**
 * 包装 bash 代码：先快照环境，再回放上次的目录与环境，跑用户代码，
 * 最后打一行标记 + cwd + 变化过的环境变量（名字 + base64 值）。
 *
 * 快照放在回放**之前**：回放写进去的变量因此会被算作「改过」，下一轮继续带着走
 * （与 wrapPowerShell 同一约定）。环境差值让 bash 自己算：`declare -A` 是 bash 4+
 * 的能力，老 bash（macOS 自带 3.2）降级成只回目录。值一律 base64 再单行回传——
 * bash 手拼 JSON 要自己转义引号/换行/反斜杠，太容易错；base64 一行放得下任意 UTF-8。
 */
export function wrapBash(code, { state = null, marker = '###PDSH-STATE###' } = {}) {
  const lines = [
    '__pdshBashState=1',
    'declare -A __pdshB 2>/dev/null || __pdshBashState=0',
    'if [ "$__pdshBashState" = 1 ]; then for __pdshN in $(compgen -e); do __pdshB["$__pdshN"]="${!__pdshN}"; done; fi',
  ]
  if (state?.cwd) lines.push(`cd ${bashQuote(state.cwd)} 2>/dev/null || true`)
  for (const [name, value] of Object.entries(state?.env ?? {})) {
    // bash 的变量名比 PowerShell 严：点、横线不合法（一般来自 PS 会话共享的状态），跳过。
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
    lines.push(`export ${name}=${bashQuote(value)}`)
  }
  lines.push(String(code ?? ''))
  lines.push(`printf '%s\\n' ${bashQuote(marker)}`)
  lines.push(`printf '__PDSH_CWD__%s\\n' "$PWD"`)
  lines.push(
    'if [ "$__pdshBashState" = 1 ]; then',
    '  declare -A __pdshA',
    '  for __pdshN in $(compgen -e); do __pdshA["$__pdshN"]="${!__pdshN}"; done',
    '  for __pdshK in "${!__pdshA[@]}"; do',
    '    if [ -z "${__pdshB[$__pdshK]+x}" ] || [ "${__pdshB[$__pdshK]}" != "${__pdshA[$__pdshK]}" ]; then',
    "      printf '__PDSH_ENV__%s\\t%s\\n' \"$__pdshK\" \"$(printf '%s' \"${__pdshA[$__pdshK]}\" | base64 | tr -d '\\n')\"",
    '    fi',
    '  done',
    'fi',
  )
  return lines.join('\n')
}

/**
 * 从 stdout 里剥出 bash 状态行（wrapBash 的输出），值按 base64 解回原文。
 * 用户代码 `exit` 或输出被截断时拿不到状态——那就保持上一次的状态，不猜
 * （与 extractState 同一约定）。
 */
export function extractBashState(stdout, marker) {
  const text = String(stdout ?? '')
  const at = text.lastIndexOf(marker)
  if (at === -1) return { stdout: text, next: null }
  const head = text.slice(0, at)
  const tail = text.slice(at + marker.length)
  let cwd
  const env = {}
  for (const raw of tail.split(/\r?\n/)) {
    if (raw.startsWith('__PDSH_CWD__')) {
      cwd = raw.slice('__PDSH_CWD__'.length)
    } else if (raw.startsWith('__PDSH_ENV__')) {
      const tab = raw.indexOf('\t')
      if (tab === -1) continue
      const name = raw.slice('__PDSH_ENV__'.length, tab)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
      env[name] = Buffer.from(raw.slice(tab + 1), 'base64').toString('utf8')
    }
  }
  if (!cwd && Object.keys(env).length === 0) return { stdout: head, next: null }
  return { stdout: head, next: { cwd: cwd || undefined, env } }
}
