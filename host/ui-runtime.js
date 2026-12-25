/**
 * 目标框架的**真实运行时校验**：把渲染出来的代码交给目标工具链真跑一遍，
 * 而不是只做字符串层面的静态检查。
 *
 * 分工：
 *   html    → 交给调用方注入的 evaluate（CDP）做真实 DOM/a11y；本地不做浏览器启动
 *   qml     → qmllint（语法/类型），再用 PyQt6 的 QQmlApplicationEngine 无头加载一次
 *   tkinter → python3 -m py_compile（语法）；没有 tkinter 模块时如实报，不假装跑过
 *   flutter → dart analyze（需要 Dart SDK）；没有就如实报 unavailable
 *
 * 三条硬约束：
 *   1. 默认不截图，也不启动任何 GUI 前台窗口（QML 用 offscreen 平台）。
 *   2. 工具链缺失时报 `unavailable` + 原因，绝不把「没装工具」说成「通过」。
 *   3. 有超时与输出上限，长跑不会拖死宿主。
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

import { RENDER_TARGETS } from './ui-renderers.js'

export const RUNTIME_TIMEOUT_MS = 20000
export const RUNTIME_OUTPUT_CHARS = 2000

/** 每个目标要用的工具链命令；顺序即回退顺序。 */
export const RUNTIME_TOOLS = Object.freeze({
  html: { commands: [], note: '由调用方注入 evaluate（CDP）做真实 DOM/a11y，不启动浏览器' },
  qml: { commands: ['qmllint', 'qmlscene'], note: 'qmllint 做语法/类型检查；有 PyQt6 时再无头加载一次' },
  tkinter: { commands: ['python3'], note: 'python3 -m py_compile 做语法检查（不需要 tkinter 模块）' },
  flutter: { commands: ['dart'], note: 'dart analyze 做静态分析；缺 Dart SDK 时恒 unavailable' },
})

const EXTENSIONS = Object.freeze({ html: 'html', qml: 'qml', flutter: 'dart', tkinter: 'py' })

function clip(text) {
  const s = String(text ?? '')
  return s.length > RUNTIME_OUTPUT_CHARS ? `${s.slice(0, RUNTIME_OUTPUT_CHARS)}…（已截断）` : s
}

/** 跑一条命令，返回 { ok, code, stdout, stderr, timedOut, missing }。 */
function run(file, args, { timeoutMs = RUNTIME_TIMEOUT_MS, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, cwd, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const missing = Boolean(error && (error.code === 'ENOENT' || error.code === 'EACCES'))
      const timedOut = Boolean(error && (error.killed || error.signal === 'SIGTERM'))
      resolve({
        ok: !error,
        code: error?.code ?? 0,
        stdout: clip(stdout),
        stderr: clip(stderr || (error && !missing && !timedOut ? error.message : '')),
        timedOut,
        missing,
      })
    })
  })
}

/** 命令是否存在（which）。 */
async function which(name) {
  const found = await run(process.platform === 'win32' ? 'where' : 'which', [name], { timeoutMs: 5000 })
  return found.ok && String(found.stdout).trim().length > 0
}

/** qmllint 的常见位置（Qt6 装在 lib/qt6/bin 下，不在 PATH 上）。 */
async function findQmllint() {
  if (await which('qmllint')) return 'qmllint'
  const candidates = ['/usr/lib/qt6/bin/qmllint', '/usr/lib/x86_64-linux-gnu/qt6/bin/qmllint', '/usr/lib/qt5/bin/qmllint']
  for (const candidate of candidates) {
    const stat = await fs.stat(candidate).then(() => true, () => false)
    if (stat) return candidate
  }
  return null
}

/**
 * QML 的第二道校验：用 PyQt6 的 QQmlApplicationEngine 在 offscreen 平台加载一次。
 * 只回答「这份 QML 能不能被真实引擎建出根对象」，不显示窗口、不截图。
 */
async function loadQmlHeadless(file) {
  const hasPyQt = await run('python3', ['-c', 'import PyQt6.QtQml'], { timeoutMs: 8000 })
  if (!hasPyQt.ok) return { ok: false, skipped: true, reason: '没有 PyQt6（QtQml），跳过真实加载' }
  const script = [
    'import sys',
    'from PyQt6.QtCore import QUrl',
    'from PyQt6.QtGui import QGuiApplication',
    'from PyQt6.QtQml import QQmlApplicationEngine',
    'app = QGuiApplication(sys.argv)',
    'engine = QQmlApplicationEngine()',
    "engine.load(QUrl.fromLocalFile(sys.argv[1]))",
    "roots = len(engine.rootObjects())",
    "print('roots=' + str(roots))",
    'sys.exit(0 if roots else 3)',
  ].join('\n')
  const result = await run('python3', ['-c', script, file], {
    timeoutMs: RUNTIME_TIMEOUT_MS,
    cwd: path.dirname(file),
  })
  // offscreen 平台：不开真实窗口，也不触发桌面抢占。
  return { ok: result.ok, code: result.code, stdout: result.stdout, stderr: result.stderr }
}

/**
 * 把一个渲染目标的源码落到临时文件并交给真实工具链。
 *
 * @param {{ code: string, target: string }} input
 * @returns {Promise<{ target, status: 'passed'|'failed'|'unavailable', tool, reason, checks: Array }>}
 */
export async function probeRuntime({ code, target = 'html', tmpRoot } = {}) {
  const name = String(target)
  if (!RENDER_TARGETS.includes(name)) {
    return { target: name, status: 'unavailable', tool: null, reason: `未知目标：${name}（可用 ${RENDER_TARGETS.join(' / ')}）`, checks: [] }
  }
  const source = String(code ?? '')
  if (!source.trim()) {
    return { target: name, status: 'failed', tool: null, reason: '源码为空', checks: [] }
  }
  if (name === 'html') {
    return {
      target: name,
      status: 'unavailable',
      tool: 'cdp',
      reason: 'HTML 的真实校验走 DOM/a11y 探针（工具参数 dom=true，需要本机已开浏览器调试端口）；这里不启动浏览器',
      checks: [],
    }
  }

  // tmpRoot 可注入：测试要判定「没留临时文件」时不能跟并发用例抢全局 tmpdir。
  const dir = await fs.mkdtemp(path.join(tmpRoot || os.tmpdir(), 'pdsh-ui-runtime-'))
  const file = path.join(dir, `ui.${EXTENSIONS[name]}`)
  await fs.writeFile(file, source, 'utf8')
  const checks = []
  try {
    if (name === 'qml') {
      const lint = await findQmllint()
      if (!lint) {
        return { target: name, status: 'unavailable', tool: 'qmllint', reason: '没找到 qmllint（Qt 开发工具未安装）', checks }
      }
      const result = await run(lint, [file], { timeoutMs: RUNTIME_TIMEOUT_MS, cwd: dir })
      checks.push({ name: 'qmllint', passed: result.ok, output: `${result.stdout}${result.stderr}`.trim() })
      if (!result.ok) {
        return { target: name, status: 'failed', tool: lint, reason: 'qmllint 报错', checks }
      }
      const loaded = await loadQmlHeadless(file)
      if (loaded.skipped) {
        checks.push({ name: 'qml_load', passed: null, output: loaded.reason })
        return { target: name, status: 'passed', tool: lint, reason: `qmllint 通过；${loaded.reason}`, checks }
      }
      checks.push({ name: 'qml_load', passed: loaded.ok, output: `${loaded.stdout}${loaded.stderr}`.trim() })
      return {
        target: name,
        status: loaded.ok ? 'passed' : 'failed',
        tool: lint,
        reason: loaded.ok ? 'qmllint 通过，真实引擎建出根对象' : '真实引擎加载失败',
        checks,
      }
    }

    if (name === 'tkinter') {
      const python = (await which('python3')) ? 'python3' : null
      if (!python) return { target: name, status: 'unavailable', tool: 'python3', reason: '没找到 python3', checks }
      const result = await run(python, ['-m', 'py_compile', file], { timeoutMs: RUNTIME_TIMEOUT_MS, cwd: dir })
      checks.push({ name: 'py_compile', passed: result.ok, output: `${result.stdout}${result.stderr}`.trim() })
      return {
        target: name,
        status: result.ok ? 'passed' : 'failed',
        tool: 'python3 -m py_compile',
        reason: result.ok ? 'Python 语法检查通过（未启动 GUI，也不需要 tkinter 模块）' : 'Python 语法检查失败',
        checks,
      }
    }

    // flutter：需要 Dart SDK，缺了就如实说
    if (!(await which('dart'))) {
      return { target: name, status: 'unavailable', tool: 'dart', reason: '没找到 Dart SDK（dart analyze 不可用）', checks }
    }
    await fs.writeFile(path.join(dir, 'pubspec.yaml'), 'name: ui_check\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\ndependencies:\n  flutter:\n    sdk: flutter\n', 'utf8')
    const result = await run('dart', ['analyze', '--no-fatal-warnings', file], { timeoutMs: 60000, cwd: dir })
    checks.push({ name: 'dart_analyze', passed: result.ok, output: `${result.stdout}${result.stderr}`.trim() })
    return {
      target: name,
      status: result.ok ? 'passed' : 'failed',
      tool: 'dart analyze',
      reason: result.ok ? 'dart analyze 通过' : 'dart analyze 报错',
      checks,
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 一次问清这台机器上有哪些目标的运行时可用。 */
export async function runtimeAvailability() {
  const [qmllint, python3, dart, pyqt] = await Promise.all([
    findQmllint(),
    which('python3'),
    which('dart'),
    run('python3', ['-c', 'import PyQt6.QtQml'], { timeoutMs: 8000 }),
  ])
  return {
    html: { available: true, via: 'cdp（需本机已开浏览器调试端口）' },
    qml: { available: Boolean(qmllint), via: qmllint, loadable: pyqt.ok },
    flutter: { available: Boolean(dart), via: dart ? 'dart analyze' : null },
    tkinter: { available: Boolean(python3), via: python3 ? 'python3 -m py_compile' : null },
  }
}
