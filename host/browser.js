/**
 * 浏览器直通：通过 CDP 与 Chrome/Edge 双向读写数据。
 *
 * 两条路径：
 *   1. 附着**已打开**的浏览器——要求它启动时带了 --remote-debugging-port。
 *      两个现实：浏览器已在运行时新命令行参数不生效（会复用现有进程）；
 *      Chrome/Edge 136 起在**默认用户目录**上直接封死调试端口（安全收紧，
 *      加参数也不监听）。所以这条路径只在用户自己开了端口的浏览器上可用。
 *   2. `launch` 起一个独立「工位」实例：--user-data-dir 固定目录 +
 *      --remote-debugging-port 强制全新进程，不碰用户正在用的浏览器、
 *      不要求重启任何东西。profile 目录固定 → 登录态持久，登一次一直有。
 *      这是 136+ 上默认可行的主路径。
 *
 * 动作：
 *   - launch   起独立工位实例（没起过才起，已在就复用）
 *   - list     列出所有标签页（HTTP /json/list，不用建 WebSocket）
 *   - eval     在目标页执行 JS 表达式，returnByValue 取回结果（读）
 *              表达式里也能写 DOM / 变量，所以天然是「写回页面」的通道（写）
 *   - activate 把目标页置前（HTTP /json/activate/<id>）
 *
 * 结果就是人读的纯文本，跟 exec.js 一个风格——宿主工具管线要无损 JSON，
 * 字符串是这条链上最省事也最不会出错的形式。
 *
 * 可注入 fetch / WebSocket / spawn / stat / sleep：真机用全局的，测试用假的。
 */
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import path from 'node:path'

/** 默认连本机。CDP 端口是浏览器启动时 --remote-debugging-port 定的。 */
export const DEFAULT_CDP_HOST = '127.0.0.1'
export const DEFAULT_CDP_PORT = 9222
export const DEFAULT_BROWSER_TIMEOUT = 15_000
/** 每个结果流最多留这么多字符，超出截断并在结果里说明。 */
export const MAX_RESULT = 200_000

/** 连不上 CDP 时的自救指引：136+ 的默认目录封死了端口，独立工位是正路。 */
export const RESCUE_HINT =
  "自救：浏览器没开调试端口（Chrome/Edge 136 起在默认用户目录上开不了，运行中的浏览器也不吃新参数）。用 action:'launch' 让插件起一个带端口的独立工位实例——不碰你正在用的浏览器，profile 固定所以登一次一直有。"

/** 截断是显式契约：调用方必须能从结果里看出「少了东西」。 */
export function truncateResult(text, cap = MAX_RESULT) {
  const value = String(text ?? '')
  if (value.length <= cap) return { text: value, truncated: false, total: value.length }
  return { text: value.slice(0, cap), truncated: true, total: value.length }
}

/**
 * 列标签页。CDP 的 HTTP 发现端点：`/json/list` 返回每个 target 的元信息，
 * 其中 `webSocketDebuggerUrl` 就是连它用的地址。
 */
export async function listTargets({
  host = DEFAULT_CDP_HOST,
  port = DEFAULT_CDP_PORT,
  timeoutMs = DEFAULT_BROWSER_TIMEOUT,
  fetchImpl = globalThis.fetch,
} = {}) {
  const url = `http://${host}:${Number(port)}/json/list`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || DEFAULT_BROWSER_TIMEOUT))
  try {
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res.ok) return { ok: false, error: `CDP 发现端点返回 HTTP ${res.status}：${url}` }
    const json = await res.json()
    if (!Array.isArray(json)) return { ok: false, error: 'CDP 发现端点返回非数组' }
    return {
      ok: true,
      targets: json
        .filter((entry) => entry && typeof entry === 'object')
        .map((entry) => ({
          id: String(entry.id ?? ''),
          type: String(entry.type ?? ''),
          title: String(entry.title ?? ''),
          url: String(entry.url ?? ''),
          webSocketDebuggerUrl: String(entry.webSocketDebuggerUrl ?? ''),
        }))
        .filter((entry) => entry.webSocketDebuggerUrl),
    }
  } catch (error) {
    return { ok: false, error: `连不上 CDP 发现端点 ${url}：${error?.message ?? String(error)}` }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 从标签页里挑目标。target 可以是：
 *   - 省略 / 空      → 第一个 type=page 的
 *   - id 精确匹配    → 直接对 id
 *   - 子串           → url 或 title 里含这个串（先 url 后 title）
 * 找不到就返回 null，调用方说人话。
 */
export function pickTarget(targets, target) {
  if (!Array.isArray(targets) || targets.length === 0) return null
  if (!target) return targets.find((entry) => entry.type === 'page') ?? targets[0] ?? null
  const byId = targets.find((entry) => entry.id === target)
  if (byId) return byId
  const byUrl = targets.find((entry) => entry.url.includes(target))
  if (byUrl) return byUrl
  return targets.find((entry) => entry.title.includes(target)) ?? null
}

/**
 * 打开一个 CDP WebSocket，发一条命令，等同 id 的响应。
 * 一个连接只发一条就关——浏览器直通是「一次一问」，不维护长连接池。
 */
export function openCdp(wsUrl, { timeoutMs = DEFAULT_BROWSER_TIMEOUT, WebSocketImpl = globalThis.WebSocket } = {}) {
  return new Promise((resolve) => {
    let ws
    const timer = setTimeout(() => {
      try {
        ws?.close?.()
      } catch {
        /* already gone */
      }
      resolve({ error: `CDP 连接超时 ${timeoutMs}ms：${wsUrl}` })
    }, Math.max(500, Number(timeoutMs) || DEFAULT_BROWSER_TIMEOUT))
    const pending = new Map()
    const settled = (value) => {
      if (settled.done) return
      settled.done = true
      clearTimeout(timer)
      resolve(value)
    }
    try {
      ws = new WebSocketImpl(wsUrl)
    } catch (error) {
      settled({ error: `CDP WebSocket 建连失败：${error?.message ?? String(error)}` })
      return
    }
    ws.onopen = () => resolve({ send: (payload) => ws.send(JSON.stringify(payload)), await: (id, waitMs) => new Promise((resolveWait) => {
      const wait = setTimeout(() => {
        pending.delete(id)
        resolveWait({ error: `CDP 命令超时 ${waitMs}ms` })
      }, Math.max(500, Number(waitMs) || DEFAULT_BROWSER_TIMEOUT))
      pending.set(id, (msg) => {
        clearTimeout(wait)
        resolveWait(msg)
      })
    }), close: () => ws.close() })
    ws.onmessage = (event) => {
      let msg
      try {
        msg = JSON.parse(String(event.data ?? ''))
      } catch {
        return
      }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        const cb = pending.get(msg.id)
        pending.delete(msg.id)
        cb(msg)
      }
    }
    ws.onerror = () => settled({ error: 'CDP WebSocket 出错（浏览器可能没开远程调试端口）' })
    ws.onclose = () => settled({ error: 'CDP WebSocket 关闭（浏览器可能没开远程调试端口）' })
  })
}

/**
 * 在目标页执行 JS。returnByValue 让结果直接回来，不用去 CDP 里翻对象引用。
 * awaitPromise 让 `async` 表达式也能等完再返回。
 *
 * 返回 { ok, value } 或 { ok:false, error }。表达式抛异常时把 exceptionDetails
 * 的文本拿回来——那是给模型看的诊断，不是静默丢掉。
 */
export async function evaluateExpression(
  wsUrl,
  expression,
  { timeoutMs = DEFAULT_BROWSER_TIMEOUT, WebSocketImpl = globalThis.WebSocket } = {},
) {
  if (!String(expression ?? '').trim()) return { ok: false, error: 'expression 为空' }
  const channel = await openCdp(wsUrl, { timeoutMs, WebSocketImpl })
  if (channel.error) return { ok: false, error: channel.error }
  const id = 1
  channel.send({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } })
  const result = await channel.await(id, timeoutMs)
  channel.close()
  if (result.error) return { ok: false, error: result.error }
  const payload = result.result ?? {}
  if (payload.exceptionDetails) {
    const detail = payload.exceptionDetails
    const text = [detail.exception?.description, detail.text].filter(Boolean).join(' · ')
    return { ok: false, error: `页面异常：${text || JSON.stringify(detail).slice(0, 300)}` }
  }
  const value = payload.result
  if (!value) return { ok: false, error: 'CDP 返回空 result' }
  if (value.type === 'string' || typeof value.value === 'string') return { ok: true, value: String(value.value ?? '') }
  if (value.value === undefined) return { ok: true, value: String(value.description ?? value.type ?? '') }
  return { ok: true, value: String(value.value) }
}

/** 把目标页置前。CDP 的 HTTP 端点，不需要 WebSocket。 */
export async function activateTarget(target, { fetchImpl = globalThis.fetch } = {}) {
  if (!target?.id) return { ok: false, error: '没有可激活的目标' }
  const url = `http://${DEFAULT_CDP_HOST}:${DEFAULT_CDP_PORT}/json/activate/${target.id}`
  try {
    const res = await fetchImpl(url, { method: 'GET' })
    if (!res.ok) return { ok: false, error: `激活返回 HTTP ${res.status}` }
    return { ok: true, target }
  } catch (error) {
    return { ok: false, error: `激活失败：${error?.message ?? String(error)}` }
  }
}

/**
 * 常见安装位置，按平台排：Edge 优先（Windows 自带），再 Chrome/Chromium。
 * 老版本只有 4 条 Windows 路径，Linux 上必然找不到——现在三个平台都覆盖。
 */
export const BROWSER_CANDIDATES = [
  // Windows
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  // Linux：Debian/Ubuntu 的 /usr/bin 名字 + 常见 /opt 实际路径
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/google/chrome/chrome',
  '/opt/microsoft/msedge/msedge',
  // macOS
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]

/** PATH 上的启动名：候选路径都没命中时兜底（apt/flatpak/snap 装法）。 */
export const BROWSER_PATH_NAMES = [
  'microsoft-edge-stable', 'microsoft-edge', 'google-chrome-stable', 'google-chrome', 'chromium-browser', 'chromium',
]

/** Windows 上 PATH 查找要补的扩展名（PATHEXT 缺失时的兜底）。 */
export const WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD'

/**
 * 找可执行文件。先按候选绝对路径找；都没有再沿 PATH 找启动名。
 * resolvePathImpl 可注入以便测试（默认按 PATH 逐个拼；win32 按 `;` 切 PATH 并补 PATHEXT）。
 */
export function findBrowserExecutable({
  statImpl = (p) => statSync(p),
  candidates = BROWSER_CANDIDATES,
  pathNames = BROWSER_PATH_NAMES,
  resolvePathImpl,
  pathEnv = process.env.PATH ?? '',
  pathExt = process.env.PATHEXT ?? WINDOWS_PATHEXT,
  platform = process.platform,
} = {}) {
  for (const candidate of candidates) {
    try {
      if (statImpl(candidate).isFile()) return candidate
    } catch {
      /* not here, try the next */
    }
  }
  const resolve = resolvePathImpl ?? ((name) => {
    // win32 的 PATH 用 `;` 分隔、路径用 `\`，且启动名通常没有扩展名（靠 PATHEXT 补）。
    const win = platform === 'win32'
    const delimiter = win ? ';' : path.delimiter
    const sep = win ? '\\' : path.sep
    const exts = win ? String(pathExt || '').split(';').map((ext) => ext.trim()).filter(Boolean) : ['']
    for (const dir of String(pathEnv ?? '').split(delimiter)) {
      if (!dir) continue
      for (const ext of exts) {
        const full = `${dir}${sep}${name}${ext}`
        try {
          if (statImpl(full).isFile()) return full
        } catch {
          /* keep looking */
        }
      }
    }
    return null
  })
  for (const name of pathNames) {
    try {
      const resolved = resolve(name)
      if (resolved) return resolved
    } catch {
      /* keep looking */
    }
  }
  return null
}

/**
 * 起独立工位实例：--user-data-dir 固定目录 + --remote-debugging-port。
 *
 * 端口已就绪就直接复用（幂等：重复调 launch 不会起第二个实例）。
 * spawn 用 detached + unref：浏览器进程独立于 host 存活，host 退出它还在。
 */
export async function launchWorkstation(
  {
    host = DEFAULT_CDP_HOST,
    port = DEFAULT_CDP_PORT,
    profileDir,
    exe,
    timeoutMs = DEFAULT_BROWSER_TIMEOUT,
  } = {},
  { spawnImpl = spawn, statImpl, resolvePathImpl, fetchImpl = globalThis.fetch, sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) {
  const find = () => findBrowserExecutable({ statImpl, resolvePathImpl })
  // 幂等：已经在跑就不起第二个。
  const ready = await listTargets({ host, port, timeoutMs: Math.min(timeoutMs, 5000), fetchImpl })
  if (ready.ok) return { ok: true, alreadyRunning: true, exe: exe ?? find() }

  const resolved = exe || find()
  if (!resolved) {
    return { ok: false, error: `没找到 Chrome/Edge 可执行文件（探测过：${BROWSER_CANDIDATES.join('；')} 及 PATH）。给 browser.exe 显式指定路径。` }
  }
  if (!profileDir) {
    return { ok: false, error: 'profileDir 未指定：工位必须用独立的 --user-data-dir（默认目录被 Chrome/Edge 136+ 封死了调试端口）' }
  }

  try {
    const child = spawnImpl(
      resolved,
      [
        `--remote-debugging-port=${Number(port) || DEFAULT_CDP_PORT}`,
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
      ],
      { detached: true, stdio: 'ignore', windowsHide: true },
    )
    child.unref?.()
  } catch (error) {
    return { ok: false, error: `启动浏览器失败：${error?.message ?? String(error)}` }
  }

  // 轮询就绪：浏览器冷启动比这个循环慢不了多少，但首启向导/策略弹窗会拖。
  const deadline = Date.now() + Math.max(2000, Number(timeoutMs) || DEFAULT_BROWSER_TIMEOUT)
  while (Date.now() < deadline) {
    await sleepImpl(300)
    const check = await listTargets({ host, port, timeoutMs: 3000, fetchImpl })
    if (check.ok) return { ok: true, alreadyRunning: false, exe: resolved }
  }
  return {
    ok: false,
    error: `工位进程已启动，但 ${host}:${port} 在 ${timeoutMs}ms 内没就绪——端口可能被别的程序占用，或浏览器版本/策略拦了调试端口。换 port 再试，或看浏览器窗口里有没有报错。`,
  }
}

/**
 * 主入口：一个动作跑完，返回纯文本。跟 exec.js 的 formatExec 同风格——
 * 首行是状态，然后是结果区，错误/超时都留痕。
 */
export async function runBrowser(
  {
    action = 'list',
    target,
    expression,
    host = DEFAULT_CDP_HOST,
    port = DEFAULT_CDP_PORT,
    timeoutMs = DEFAULT_BROWSER_TIMEOUT,
    profileDir,
    exe,
    userApproved = false,
  } = {},
  { fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, spawnImpl, statImpl, sleepImpl } = {},
) {
  const started = Date.now()
  const head = (ok) => `browser ${ok ? 'ok' : 'fail'} · ${Date.now() - started}ms · cdp ${host}:${port}`
  const fail = (message) => `${head(false)}\n--- error ---\n${message}`

  if (action === 'launch') {
    const launched = await launchWorkstation(
      { host, port, profileDir, exe, timeoutMs },
      { spawnImpl, statImpl, fetchImpl, sleepImpl },
    )
    if (!launched.ok) return fail(launched.error)
    const listed = await listTargets({ host, port, timeoutMs, fetchImpl })
    const lines = [
      head(true),
      launched.alreadyRunning ? '--- 工位已在运行，直接复用 ---' : '--- 工位已启动（独立 profile，不碰你正在用的浏览器） ---',
      launched.exe ?? '(unknown exe)',
    ]
    if (listed.ok) {
      lines.push(`--- ${listed.targets.length} 个标签页 ---`)
      lines.push(listed.targets.map((entry) => `${entry.id} · ${entry.type} · ${entry.title} · ${entry.url}`).join('\n') || '(空)')
    }
    return lines.join('\n')
  }

  if (action === 'list') {
    const listed = await listTargets({ host, port, timeoutMs, fetchImpl })
    if (!listed.ok) return `${fail(listed.error)}\n\n${RESCUE_HINT}`
    const lines = listed.targets.map((entry) => `${entry.id} · ${entry.type} · ${entry.title} · ${entry.url}`)
    return `${head(true)}\n--- ${listed.targets.length} 个标签页 ---\n${lines.join('\n') || '(空)'}`
  }

  if (action === 'activate') {
    // 抢占型：CDP /json/activate 会把目标标签/窗口置前，可能盖住用户正在看的窗口。
    // 与桌面抢占同口径：必须先请示用户，带 userApproved:true 才执行。
    if (!userApproved) return fail('activate 会把目标标签/窗口置前（抢占前台）。先请示用户，得到同意后带 userApproved:true 重试；只读用 list，交互用 eval。')
    const listed = await listTargets({ host, port, timeoutMs, fetchImpl })
    if (!listed.ok) return `${fail(listed.error)}\n\n${RESCUE_HINT}`
    const picked = pickTarget(listed.targets, target)
    if (!picked) return fail(`没找到目标页：${target ?? '(默认第一个 page)'}（共 ${listed.targets.length} 个）`)
    const activated = await activateTarget(picked, { fetchImpl })
    if (!activated.ok) return fail(activated.error)
    return `${head(true)}\n--- 已置前 ---\n${picked.id} · ${picked.url}`
  }

  if (action === 'eval') {
    const listed = await listTargets({ host, port, timeoutMs, fetchImpl })
    if (!listed.ok) return `${fail(listed.error)}\n\n${RESCUE_HINT}`
    const picked = pickTarget(listed.targets, target)
    if (!picked) return fail(`没找到目标页：${target ?? '(默认第一个 page)'}（共 ${listed.targets.length} 个）`)
    const evaluated = await evaluateExpression(picked.webSocketDebuggerUrl, expression, { timeoutMs, WebSocketImpl })
    if (!evaluated.ok) return fail(evaluated.error)
    const cut = truncateResult(evaluated.value)
    const lines = [head(true), '--- result ---', cut.text.replace(/\s+$/, '') || '(空)']
    if (cut.truncated) lines.push(`[已截断：只保留前 ${MAX_RESULT} 字符]`)
    return lines.join('\n')
  }

  return fail(`不支持的 action：${action ?? ''}（可用：launch / list / eval / activate）`)
}
