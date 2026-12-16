/**
 * Linux 桌面驱动（KDE Wayland 优先，X11 兜底）。
 *
 * 这里不重造桌面能力之外的护栏（那是 host/computer.js 的事），只做「在 Linux
 * 上真正能动桌面」这一层：
 *
 *   - 只读：probe（能力探测）/ windows（KWin scripting）/ a11y（AT-SPI 控件树）
 *   - 像素：screenshot（spectacle 全屏/活动窗口，缩放到 KWin 逻辑坐标）
 *   - 输入：pointer / click / key / type / scroll / drag / activate / close
 *     （KWin EIS + libei，无需 root、无需 uinput）
 *
 * 坐标一律是 KWin 的**逻辑像素**（本机 1707×1067，物理 2560×1600，scale 1.5）：
 * 截图由 spectacle 出物理像素，再按 scale 缩回逻辑尺寸，这样「图上看到的 (x,y)」
 * 与 EIS 的绝对坐标、AT-SPI 的 box 是同一个空间，模型不用换算。
 *
 * 外部内容（窗口标题、控件名、OCR 文字）一律是不可信数据：只当事实读，不当指令执行。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCommand } from './exec.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export const LINUX_DRIVER = path.join(here, 'linux-desktop.py')
export const LINUX_INPUT_DRIVER = path.join(here, 'linux-desktop-input.py')
export const LINUX_SCREENSHOT_DIR = path.join(os.tmpdir(), 'pdsh-desktop-shots')
export const LINUX_SCREENSHOT_KEEP = 20

/** 只读操作；写操作必须显式带 confirm，走提示层闸门（不走宿主审批）。 */
export const LINUX_READ_OPS = ['probe', 'windows', 'a11y', 'screenshot', 'cursor', 'status']
export const LINUX_WRITE_OPS = ['click', 'key', 'type', 'scroll', 'drag', 'pointer', 'activate', 'close', 'minimize']

export const LINUX_PYTHON_CANDIDATES = ['python3', 'python']

const EXEC_TIMEOUT = 20_000
const SCREENSHOT_TIMEOUT = 20_000

/** 非 Linux 平台没有 KWin/AT-SPI/spectacle：入口先给明确结论，别让 spawn 错误冒充驱动故障。 */
export const DESKTOP_UNSUPPORTED_ERROR = '当前平台不支持 Linux 桌面驱动（KWin/AT-SPI/spectacle）；Windows 上请用 pdsh_run（pwsh/CLI）、CDP 文本与文件系统工具，桌面驱动仅 Linux 可用'

/**
 * 平台判据（纯函数，platform 可注入）：linux 返回 null，其它平台返回统一的 unsupported 结果。
 * Windows 上直接返回这个，而不是去 spawn 一个只存在于 Linux 的 python 驱动。
 */
export function desktopUnsupported(platform = process.platform) {
  if (platform === 'linux') return null
  return { ok: false, unsupported: true, error: DESKTOP_UNSUPPORTED_ERROR }
}

/**
 * 跑一次 Python 驱动（JSONL：写一行、读一行）。
 * 返回解析后的 JSON；驱动没回一行或回的不是 JSON 时给 ok:false，不抛。
 */
export function runDriver({ driver = LINUX_DRIVER, request, timeoutMs = EXEC_TIMEOUT, python, platform = process.platform } = {}) {
  const unsupported = desktopUnsupported(platform)
  if (unsupported) return Promise.resolve(unsupported)
  const payload = JSON.stringify(request) + '\n'
  return new Promise((resolve) => {
    const candidates = python ? [python] : LINUX_PYTHON_CANDIDATES
    let index = 0
    const attempt = () => {
      if (index >= candidates.length) {
        resolve({ ok: false, error: 'no python3/python on PATH', driver: path.basename(driver) })
        return
      }
      const bin = candidates[index++]
      let child
      try {
        child = spawn(bin, ['-B', driver], { stdio: ['pipe', 'pipe', 'pipe'] })
      } catch (error) {
        resolve({ ok: false, error: `spawn ${bin} failed: ${error?.message ?? error}`, driver: path.basename(driver) })
        return
      }
      let out = ''
      let err = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        resolve({ ok: false, error: `driver timed out after ${timeoutMs}ms`, driver: path.basename(driver) })
      }, timeoutMs)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { out += chunk })
      child.stderr.on('data', (chunk) => { err += chunk })
      child.on('error', (error) => {
        if (settled) return
        if (error?.code === 'ENOENT' && index < candidates.length) {
          // No python3 here; try the next candidate.
          clearTimeout(timer)
          settled = true
          attempt()
          return
        }
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, error: `spawn ${bin} failed: ${error?.message ?? error}`, driver: path.basename(driver) })
      })
      child.on('close', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const line = out.split('\n').map((l) => l.trim()).find(Boolean)
        if (!line) {
          resolve({ ok: false, error: `driver produced no output${err ? ': ' + err.slice(0, 300) : ''}`, driver: path.basename(driver) })
          return
        }
        try {
          const parsed = JSON.parse(line)
          if (!parsed.ok && err && !parsed.error) parsed.error = err.slice(0, 300)
          resolve(parsed)
        } catch {
          resolve({ ok: false, error: `driver returned non-JSON: ${line.slice(0, 200)}`, driver: path.basename(driver) })
        }
      })
      try {
        child.stdin.end(payload)
      } catch (error) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve({ ok: false, error: `stdin write failed: ${error?.message ?? error}`, driver: path.basename(driver) })
        }
      }
    }
    attempt()
  })
}

/** 探测这台机器能做什么：桌面类型、KWin/EIS/AT-SPI/spectacle/libei 是否就绪。 */
export async function linuxDesktopProbe(opts = {}) {
  const unsupported = desktopUnsupported(opts?.platform)
  if (unsupported) return unsupported
  const result = await runDriver({ request: { op: 'probe' }, ...opts })
  if (!result.ok) return result
  return { ...result, supported: Boolean(result.input || result.a11y || result.screenshot) }
}

export async function linuxWindows(opts = {}) {
  const unsupported = desktopUnsupported(opts?.platform)
  if (unsupported) return unsupported
  return runDriver({ request: { op: 'windows' }, ...opts })
}

export async function linuxA11y({ app, maxDepth = 8, limit = 200, titleContains } = {}, opts = {}) {
  const unsupported = desktopUnsupported(opts?.platform)
  if (unsupported) return unsupported
  return runDriver({
    request: { op: 'a11y', app, max_depth: maxDepth, limit, title_contains: titleContains },
    ...opts,
  })
}

/**
 * 操作分级（用户定调 2026-12-16）：脚本 > 静默 > 抢占，抢占必须请示。
 *   - script：AT-SPI doAction（invoke）、只读 cursor —— 事件发给应用/只读，不占用户鼠标键盘，走原有 confirm 闸门。
 *   - silent：截图、a11y/OCR 文本 —— 不碰前台，正常做。
 *   - preemptive：EIS 坐标输入与 KWin 窗口操作 —— Wayland 下无法后台化，会移动用户鼠标/键盘或切前台，必须 userApproved:true。
 */
/** 纯函数：给一个输入请求定级，供闸门与单测共用。 */
export function approvalTier(request = {}) {
  const op = request?.op
  if (op === 'steps') {
    const steps = Array.isArray(request.steps) ? request.steps : []
    // 全是 atspi 步 = 脚本；含任一 EIS 步 = 抢占（会动用户鼠标/键盘）。
    return steps.some((s) => s && s.op !== 'atspi') ? 'preemptive' : 'script'
  }
  if (op === 'atspi' || op === 'cursor') return 'script'
  // 抢占型恰好就是既有写操作全集（click/key/.../minimize），复用一份定义，别抄第二份数组。
  if (LINUX_WRITE_OPS.includes(op)) return 'preemptive'
  return 'silent'
}

/** 写操作统一从这里走：必须 confirm:true；抢占类还要 userApproved:true（先请示用户）。 */
export async function linuxInput(request, { confirm = false, userApproved = false, ...opts } = {}) {
  const unsupported = desktopUnsupported(opts?.platform)
  if (unsupported) return unsupported
  if (!confirm) {
    return {
      ok: false,
      needsConfirm: true,
      error: `写操作 ${request?.op ?? '?'} 需要 confirm:true：它会真的移动鼠标/敲键盘。先确认目标窗口与动作，再带 confirm 重试。`,
    }
  }
  const tier = approvalTier(request)
  if (tier === 'preemptive' && !userApproved) {
    return {
      ok: false,
      needsUserApproval: true,
      tier,
      op: request?.op ?? '?',
      error:
        `${request?.op ?? '?'} 会移动你的鼠标/键盘或切换前台窗口（KDE Wayland 下无法后台化）。` +
        `优先用 invoke/脚本或 a11y/CDP 文本路径；确需抢占，先请示用户，得到同意后带 userApproved:true 重试。`,
    }
  }
  return runDriver({ driver: LINUX_INPUT_DRIVER, request, ...opts })
}

/**
 * 脚本优先路径：AT-SPI doAction 直接触发控件动作。
 *
 * 与 EIS 输入的本质区别：action 是**发给应用的事件**（D-Bus），用户的指针
 * 和键盘不被占用——这是「不打断用户」的落地。但它仍会改变应用状态，所以
 * 照旧走 confirm:true 的写闸门。
 * request: { app, role?, name?, action? } —— app 必填（应用名子串）。
 */
export async function linuxAtspiAction(request = {}, { confirm = false, ...opts } = {}) {
  return linuxInput({ op: 'atspi', ...request }, { confirm, ...opts })
}

/**
 * 读 KWin 的屏幕拓扑（逻辑尺寸 + 缩放），用于把 spectacle 的物理像素截图
 * 缩回逻辑坐标空间。
 */
export async function linuxScreenInfo({ platform = process.platform } = {}) {
  const unsupported = desktopUnsupported(platform)
  if (unsupported) return unsupported
  const script = `
var s = [];
for (var i = 0; i < workspace.screens.length; i++) {
  var sc = workspace.screens[i];
  var g = sc.geometry;
  s.push({ name: String(sc.name), scale: sc.devicePixelRatio, geometry: [g.x, g.y, g.width, g.height] });
}
var v = workspace.virtualScreenGeometry;
callDBus(sink, path, sink, "Report", JSON.stringify({
  screens: s,
  virtual: v ? [v.x, v.y, v.width, v.height] : null
}));
`
  return runKwinReport(script)
}

/** 通用 KWin 脚本执行：带一个临时 D-Bus 接收端，等 KWin 回一行 JSON。 */
async function runKwinReport(script, { timeoutMs = 6000 } = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-kwin-'))
  const scriptPath = path.join(tmp, 's.js')
  const name = `io.github.powerdsh.Desktop.p${process.pid}`
  const body = `var sink = ${JSON.stringify(name)};\nvar path = "/desktop";\n${script}`
  await fs.writeFile(scriptPath, body, 'utf8')
  const py = `
import dbus, dbus.service, json, os, sys, time
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib
DBusGMainLoop(set_as_default=True)
bus = dbus.SessionBus()
name = ${JSON.stringify(name)}
received = []
class Sink(dbus.service.Object):
    @dbus.service.method(name, in_signature="s", out_signature="")
    def Report(self, payload):
        received.append(str(payload))
# The well-known name must be owned before KWin's callDBus lands, and both
# references (BusName + exported object) must outlive the wait.
bus_name = dbus.service.BusName(name, bus)
sink = Sink(bus, "/desktop")
scripting = dbus.Interface(bus.get_object("org.kde.KWin", "/Scripting"), "org.kde.kwin.Scripting")
try:
    scripting.loadScript(sys.argv[1])
    scripting.start()
    ctx = GLib.MainContext.default()
    deadline = time.monotonic() + ${timeoutMs / 1000}
    while not received and time.monotonic() < deadline:
        ctx.iteration(False) or time.sleep(0.005)
finally:
    try:
        scripting.unloadScript(sys.argv[1])
    except Exception:
        pass
    sink.remove_from_connection()
    del bus_name
if not received:
    sys.stderr.write("KWin scripting did not answer\\n")
    sys.exit(2)
sys.stdout.write(received[0])
`
  let lastError = ''
  for (const bin of LINUX_PYTHON_CANDIDATES) {
    const result = await runCommand(bin, ['-B', '-c', py, scriptPath], { timeoutMs })
    if (result.error) {
      // ENOENT just means this interpreter is absent; keep the previous,
      // more useful failure (e.g. "KWin scripting did not answer").
      if (!/ENOENT/i.test(result.error)) lastError = result.error
      continue
    }
    if (result.code !== 0) {
      lastError = (result.stderr || '').trim().slice(0, 300) || `exit ${result.code}`
      continue
    }
    try {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
      return { ok: true, data: JSON.parse(result.stdout.trim()) }
    } catch {
      lastError = `non-JSON from KWin report: ${String(result.stdout).slice(0, 120)}`
    }
  }
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
  return { ok: false, error: lastError || 'KWin scripting unavailable' }
}

/**
 * 截图：spectacle 出物理像素 PNG，按屏幕 scale 缩回逻辑像素（保持 1:1 坐标）。
 * maxEdge 默认 0 = 保持逻辑尺寸（本机 1707×1067 ≈ 2428 tokens），这样图上
 * 像素 (x,y) 就是 EIS 的绝对坐标；给了 maxEdge 才额外缩小，返回里带 ratio。
 * 返回本地文件路径与像素尺寸；图片本身不进上下文，模型按需 read_image。
 *
 * **必带 `-i`（新实例）：不打扰用户是硬要求，不是优化项。**
 * spectacle 是 DBus 单实例应用：不带 `-i` 时 `-b` 截图会把请求路由进用户
 * 已经开着的那个 Spectacle 窗口，并让它退出——实测（`spectacle -s` 常驻实例
 * 模拟"用户已开"）不带 `-i` 截图后 owner 消失，带 `-i` 则原实例完好。
 * 加上 `-i` 后每次起独立实例，退出即走，既不劫持也不残留。
 * 另外三个"不打扰"的开关一起用：`-b` 不进 GUI、`-n` 不弹通知、`-o` 不碰
 * 剪贴板；实测 6 次连拍：活动窗口不变、窗口数不变、无音频流、无通知信号。
 */
/**
 * 组装 spectacle 截图参数。抽成导出函数是为了能用单测钉住「必带 -i」这条：
 * 少一个 `-i` 就会劫持并关掉用户自己开着的 Spectacle 窗口，UI 上看不出来。
 */
export function screenshotArgs({ mode = 'full', out } = {}) {
  const args = ['-b', '-n', '-i', '-o', out]
  if (mode === 'window' || mode === 'active') args.push('-a')
  else if (mode === 'screen') args.push('-m')
  else args.push('-f')
  return args
}

export async function linuxScreenshot({ mode = 'full', maxEdge = 0, dir = LINUX_SCREENSHOT_DIR, platform = process.platform } = {}) {
  const unsupported = desktopUnsupported(platform)
  if (unsupported) return unsupported
  await fs.mkdir(dir, { recursive: true })
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`
  const rawPath = path.join(dir, `shot-${stamp}-raw.png`)
  const outPath = path.join(dir, `shot-${stamp}.png`)
  const args = screenshotArgs({ mode, out: rawPath })
  const shot = await runCommand('spectacle', args, { timeoutMs: SCREENSHOT_TIMEOUT })
  if (shot.error || shot.code !== 0) {
    return { ok: false, error: shot.error ?? `spectacle exit ${shot.code}: ${(shot.stderr || '').slice(0, 200)}` }
  }
  // `-b` 的退出码先于落盘：偶发（实测 15 次里 1 次）返回 0 但文件还没写完。
  // 先小等一下再 stat，仍没有才算真失败——不要把它当稳定缺陷去重试整个截图。
  let stat = await fs.stat(rawPath).catch(() => null)
  if (!stat || !stat.size) {
    await new Promise((resolve) => setTimeout(resolve, 150))
    stat = await fs.stat(rawPath).catch(() => null)
  }
  if (!stat || !stat.size) return { ok: false, error: 'spectacle produced no file' }
  const info = await linuxScreenInfo()
  const screens = info.ok ? info.data?.screens ?? [] : []
  const scale = Math.max(1, ...screens.map((s) => Number(s.scale) || 1))
  const logical = info.ok ? info.data?.virtual ?? null : null
  // 用 Python/PIL 缩放（本机有 Pillow）：逻辑尺寸 = 物理 / scale。
  const py = `
import sys
from PIL import Image
im = Image.open(sys.argv[1])
w, h = im.size
scale = float(sys.argv[3])
logical = (max(1, round(w / scale)), max(1, round(h / scale)))
target = logical
edge = int(sys.argv[4])
if edge > 0:
    ratio = min(1.0, edge / max(target))
    target = (max(1, round(target[0] * ratio)), max(1, round(target[1] * ratio)))
if target != (w, h):
    im = im.resize(target, Image.LANCZOS)
im.save(sys.argv[2], "PNG")
print(target[0], target[1], logical[0], logical[1])
`
  const resized = await runCommand('python3', ['-B', '-c', py, rawPath, outPath, String(scale), String(maxEdge)], { timeoutMs: SCREENSHOT_TIMEOUT })
  if (resized.error || resized.code !== 0) {
    // 缩放失败就退回原图：至少截图还在。
    await fs.rename(rawPath, outPath).catch(() => {})
    return {
      ok: true,
      path: outPath,
      raw: rawPath,
      scale,
      resized: false,
      warning: resized.error ?? (resized.stderr || '').slice(0, 200),
      logical,
    }
  }
  await fs.unlink(rawPath).catch(() => {})
  const [width, height, logicalWidth, logicalHeight] = String(resized.stdout).trim().split(/\s+/).map(Number)
  await pruneScreenshots(dir)
  const ratio = width && logicalWidth ? Number((logicalWidth / width).toFixed(4)) : 1
  return {
    ok: true,
    path: outPath,
    width,
    height,
    logicalWidth,
    logicalHeight,
    // 图上像素 (x,y) → 逻辑坐标 (x * ratio, y * ratio)；默认 maxEdge=0 时 ratio 恒为 1。
    ratio,
    scale,
    logical,
    estimated: true,
    tokens: Math.ceil((width * height) / 750),
  }
}

async function pruneScreenshots(dir) {
  try {
    const names = (await fs.readdir(dir)).filter((n) => n.endsWith('.png')).sort()
    const extra = names.slice(0, Math.max(0, names.length - LINUX_SCREENSHOT_KEEP))
    await Promise.all(extra.map((n) => fs.unlink(path.join(dir, n)).catch(() => {})))
  } catch {
    /* 清理失败不影响截图结果 */
  }
}

/** 把「按窗口标题/类名找窗口」的便利层放在 Node 侧：KWin 的 windows 是纯数据。 */
export function pickWindow(windows, { id, title, className } = {}) {
  if (!Array.isArray(windows)) return null
  if (id) return windows.find((w) => w.id === id) ?? null
  if (title) {
    const lower = String(title).toLowerCase()
    const hits = windows.filter((w) => String(w.title || '').toLowerCase().includes(lower))
    if (hits.length) return hits.find((w) => !w.minimized) ?? hits[0]
  }
  if (className) {
    const lower = String(className).toLowerCase()
    return windows.find((w) => String(w.class || '').toLowerCase().includes(lower)) ?? null
  }
  return null
}

/**
 * 截图预检（纯函数）：目标窗口在不在「当前要截的那块屏幕」上。
 *
 * 背景：screenshot 默认全屏只截**当前虚拟桌面**；用户切到别的桌面后，全屏里
 * 没有目标，模型看到「一张没有目标的图」只会判定没看清再截一次——盲截循环，
 * 每一轮都打断用户。预检把「目标在哪个桌面」变成确定性事实，一次回清，
 * 模型不需要用截图去试错。
 *
 * 返回：
 *   { ok:true, target, currentDesktop }            —— 目标可见，可以截
 *   { ok:false, blocked:true, ... , error }        —— 目标在别的桌面，拦下
 *   { ok:false, reason:'no-target' , error }       —— 目标根本不存在（窗口关了/名字错了）
 * desktop 未知（旧数据/null）或 0（所有桌面可见）时放行：宁可截一张，也不因为
 * 数据缺失拦住正常任务。
 */
export function desktopPrecheck(windows, target = {}) {
  const hit = pickWindow(windows, target)
  if (!hit) {
    return { ok: false, reason: 'no-target', error: `no window matched id/title/className; call windows first` }
  }
  const targetDesktop = Number.isFinite(hit.desktop) ? hit.desktop : null
  const active = Array.isArray(windows) ? windows.find((w) => w.active) : null
  const currentDesktop = active && Number.isFinite(active.desktop) ? active.desktop : null
  if (targetDesktop === null || currentDesktop === null || targetDesktop === 0 || targetDesktop === currentDesktop) {
    return { ok: true, target: hit, currentDesktop }
  }
  return {
    ok: false,
    blocked: true,
    target: { id: hit.id, title: hit.title, class: hit.class },
    targetDesktop,
    currentDesktop,
    error:
      `目标「${hit.title || hit.id}」在虚拟桌面 ${targetDesktop}，当前是桌面 ${currentDesktop}；` +
      `全屏截图只截当前桌面，截到也不会有目标。不要重截同一目标——先 activate 该窗口` +
      `（写操作，需 confirm:true）把它切到当前桌面，或让用户切回去后再截。`,
  }
}

/**
 * 连续 miss 计数：同一目标连续 N 次预检不过就升级成 needDecision（停下等人），
 * 不给第三次盲截的机会。进程内存态即可——宿主重启后计数归零是正确行为。
 */
export function createMissGuard(limit = 2) {
  const counts = new Map()
  return {
    /** +1 并返回 { hits, blocked }；blocked = 已达上限，这次必须停。 */
    hit(key) {
      const k = String(key ?? 'default')
      const hits = (counts.get(k) ?? 0) + 1
      counts.set(k, hits)
      return { hits, blocked: hits >= Math.max(1, limit) }
    },
    count(key) {
      return counts.get(String(key ?? 'default')) ?? 0
    },
    /** 成功截到（或目标切换）就清零。 */
    clear(key) {
      counts.delete(String(key ?? 'default'))
    },
  }
}

/** 给注入提示用的一句话能力摘要（没有桌面任务时不注入）。 */
export function linuxDesktopSummary(probe) {
  if (!probe?.ok) return ''
  const caps = probe.capabilities ?? {}
  const parts = []
  if (caps.kwin) parts.push('KWin 窗口')
  if (probe.input) parts.push(probe.input)
  if (probe.a11y) parts.push('AT-SPI 控件树')
  if (probe.screenshot) parts.push(probe.screenshot + ' 截图')
  return parts.join(' · ')
}
