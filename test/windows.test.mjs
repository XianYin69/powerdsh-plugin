/**
 * Windows 支持：跨平台逻辑全部参数化（platform 注入），在 Linux 上用 win32 形状输入覆盖。
 * 覆盖：quality 的 shell 选择、core 的 .cmd 包装、exec-policy 的 Windows 危险规则、
 * guard 的内存兜底、Linux 桌面驱动的平台早退、vision 的 py/tesseract、
 * backup 的 tar 探测、browser 的 PATH+PATHEXT 解析。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { shellFor } from '../host/quality.js'
import { DEFAULT_CONFIG, needsCmdWrapper, run } from '../host/core.js'
import { scanCode } from '../host/exec-policy.js'
import { DEFAULT_GUARD_CONFIG, assessSystem, sampleSystem } from '../host/guard.js'
import {
  DESKTOP_UNSUPPORTED_ERROR,
  desktopUnsupported,
  linuxA11y,
  linuxAtspiAction,
  linuxDesktopProbe,
  linuxInput,
  linuxScreenInfo,
  linuxScreenshot,
  linuxWindows,
  runDriver,
} from '../host/linux-desktop.js'
import { DESKTOP_RULES } from '../host/computer.js'
import { normalizeVisionError, pythonFor } from '../host/vision.js'
import { TAR_MISSING_REASON, createBackup, probeTar, resetTarProbe, restoreBackup } from '../host/backup.js'
import { findBrowserExecutable } from '../host/browser.js'

// ------------------------------------------------------------------ quality

test('quality shellFor：win32 走 cmd /d /s /c，POSIX 走 sh -c', () => {
  assert.deepEqual(shellFor('npm test', 'win32'), ['cmd', ['/d', '/s', '/c', 'npm test']])
  assert.deepEqual(shellFor('npm test', 'linux'), ['sh', ['-c', 'npm test']])
  assert.deepEqual(shellFor('npm test', 'darwin'), ['sh', ['-c', 'npm test']])
})

// ------------------------------------------------------------------ core

test('core：DEFAULT_CONFIG 有 execDefaultShell 入口（空串 = 按平台选）', () => {
  assert.equal(DEFAULT_CONFIG.execDefaultShell, '')
})

test('core：needsCmdWrapper 只对 win32 的 .cmd/.bat 为真', () => {
  assert.equal(needsCmdWrapper('deploy.cmd', 'win32'), true)
  assert.equal(needsCmdWrapper('build.BAT', 'win32'), true)
  assert.equal(needsCmdWrapper(' deploy.cmd ', 'win32'), true)
  assert.equal(needsCmdWrapper('deploy.cmd', 'linux'), false)
  assert.equal(needsCmdWrapper('deploy.cmd', 'darwin'), false)
  assert.equal(needsCmdWrapper('git', 'win32'), false)
  assert.equal(needsCmdWrapper('node.exe', 'win32'), false)
})

test('core run：win32 的 .cmd/.bat 用 cmd /d /s /c 包一层，其余原样 execFile', async () => {
  const calls = []
  const exec = (bin, argv, opts, cb) => {
    calls.push({ bin, argv, timeout: opts.timeout })
    cb(null, 'done', '')
  }
  const wrapped = await run('deploy.cmd', ['--flag'], { platform: 'win32', exec })
  assert.deepEqual(calls[0], { bin: 'cmd', argv: ['/d', '/s', '/c', 'deploy.cmd', '--flag'], timeout: 120000 })
  assert.equal(wrapped.ok, true)
  assert.equal(wrapped.stdout, 'done')

  const direct = await run('git', ['status'], { platform: 'win32', exec })
  assert.deepEqual(calls[1], { bin: 'git', argv: ['status'], timeout: 120000 })
  assert.equal(direct.ok, true)

  const posix = await run('deploy.cmd', [], { platform: 'linux', exec })
  assert.deepEqual(calls[2], { bin: 'deploy.cmd', argv: [], timeout: 120000 })
  assert.equal(posix.ok, true)
})

// ------------------------------------------------------------------ exec-policy

const scanWin = (code) => scanCode({ code, shell: 'pwsh', platform: 'win32' })

test('exec-policy win32：盘根删除/格式化/杀 DSH 一律拒绝', () => {
  const blocked = [
    'Remove-Item -Recurse -Force C:\\',
    String.raw`Remove-Item -Path C:\ -Recurse`,
    'Format-Volume -DriveLetter D',
    'taskkill /IM dsh.exe /F',
    'taskkill /IM dsh /F',
    'rd /s /q C:\\',
    'rmdir /s /q D:/',
  ]
  for (const code of blocked) assert.equal(scanWin(code).blocked, true, code)
  assert.equal(scanWin('Remove-Item -Recurse -Force C:\\').id, 'win-remove-item-root')
  assert.equal(scanWin('Format-Volume -DriveLetter D').id, 'win-format-volume')
  assert.equal(scanWin('taskkill /IM dsh /F').id, 'win-kill-dsh')
  assert.equal(scanWin('rd /s /q C:\\').id, 'win-rd-root')
})

test('exec-policy win32：正常 PowerShell 命令不误伤', () => {
  const allowed = [
    String.raw`Remove-Item -Recurse -Force .\node_modules`,
    String.raw`Remove-Item C:\temp\old.log`,
    String.raw`Remove-Item -Recurse -Force .\dist`,
    String.raw`Get-ChildItem -Recurse C:\ | Select-Object -First 5`,
    'taskkill /PID 1234 /F',
    String.raw`rd /s /q .\build`,
    'npm test',
  ]
  for (const code of allowed) assert.equal(scanWin(code).blocked, false, code)
  // Windows 规则不在 linux 上生效（真 Windows 部署时 platform 默认就是 win32）
  assert.equal(scanCode({ code: 'Format-Volume -DriveLetter D' }).blocked, false)
})

test('exec-policy：rm 的 Windows 盘根形状也被拦（与平台无关）', () => {
  for (const code of ['rm -rf C:\\', 'rm -rf C:/', 'rm -rf \\']) {
    assert.equal(scanCode({ code }).blocked, true, code)
  }
  assert.equal(scanCode({ code: 'rm -rf ./dist' }).blocked, false)
  assert.equal(scanCode({ code: 'rm -rf C:\\Users\\me\\tmp' }).blocked, false)
})

// ------------------------------------------------------------------ guard

test('guard：非 Linux（win32 形状）用 os.freemem/os.totalmem 算 memRatio', async () => {
  const s = await sampleSystem({
    platform: 'win32',
    readFile: async () => {
      throw new Error('win32 没有 /proc')
    },
    loadavg: () => [2, 0, 0],
    cpuCount: () => 4,
    freemem: () => 400,
    totalmem: () => 4096,
  })
  assert.equal(s.platform, 'win32')
  assert.equal(s.memRatio, 400 / 4096)
  assert.equal(s.perCpu, 0.5)
  // 0.0977 ≤ 0.12 → soft（护栏在 Windows 上也真的会限流，而不是永远 none）
  const a = assessSystem(s, DEFAULT_GUARD_CONFIG)
  assert.equal(a.level, 'soft')
  assert.match(a.reasons.join('、'), /可用内存/)
})

test('guard：Linux 上 /proc 读不到时同样退回 os 口径（fail-open 且不失效）', async () => {
  const s = await sampleSystem({
    platform: 'linux',
    readFile: async () => {
      throw new Error('ENOENT: /proc/meminfo')
    },
    loadavg: () => [1, 1, 1],
    cpuCount: () => 2,
    freemem: () => 100,
    totalmem: () => 1000,
  })
  assert.equal(s.platform, 'linux')
  assert.equal(s.memRatio, 0.1)
})

// ------------------------------------------------------------------ linux desktop

test('linux-desktop：非 linux 平台入口早退 unsupported，不 spawn 驱动', async () => {
  assert.equal(desktopUnsupported('linux'), null)
  assert.equal(desktopUnsupported('darwin')?.unsupported, true)
  const win = { platform: 'win32' }
  const entries = [
    ['linuxDesktopProbe', () => linuxDesktopProbe(win)],
    ['linuxWindows', () => linuxWindows(win)],
    ['linuxA11y', () => linuxA11y({ app: 'konsole' }, win)],
    ['linuxInput', () => linuxInput({ op: 'click', x: 1, y: 2 }, { confirm: true, platform: 'win32' })],
    ['linuxAtspiAction', () => linuxAtspiAction({ app: 'konsole', name: '保存' }, { confirm: true, platform: 'win32' })],
    ['linuxScreenInfo', () => linuxScreenInfo(win)],
    ['linuxScreenshot', () => linuxScreenshot(win)],
    ['runDriver', () => runDriver({ driver: 'whatever.py', request: { op: 'probe' }, platform: 'win32' })],
  ]
  for (const [name, call] of entries) {
    const result = await call()
    assert.equal(result.ok, false, name)
    assert.equal(result.unsupported, true, name)
    assert.equal(result.error, DESKTOP_UNSUPPORTED_ERROR, name)
  }
  // 平台早退优先于 confirm 检查：Windows 上不会先回 needsConfirm
  const noConfirm = await linuxInput({ op: 'click' }, { platform: 'win32' })
  assert.equal(noConfirm.unsupported, true)
  assert.equal(noConfirm.needsConfirm, undefined)
  // 也不该泄露抢占闸门的三态标记（needsUserApproval 是 Linux 桌面语义）
  const confirmed = await linuxInput({ op: 'click', x: 1, y: 2 }, { confirm: true, userApproved: true, platform: 'win32' })
  assert.equal(confirmed.unsupported, true)
  assert.equal(confirmed.needsUserApproval, undefined)
  assert.equal(confirmed.tier, undefined)
  assert.match(DESKTOP_UNSUPPORTED_ERROR, /pdsh_run/)
})

test('DESKTOP_RULES 措辞平台中性：不写死 KDE Wayland，明确 Windows 降级路径', () => {
  assert.ok(DESKTOP_RULES.some((r) => /平台边界/.test(r) && /Windows/.test(r) && /unsupported/.test(r)))
  assert.ok(!DESKTOP_RULES.some((r) => /KDE Wayland/.test(r)), '规则不该把 Linux 专属平台写死')
})

// ------------------------------------------------------------------ vision

test('vision：pythonFor 在 win32 用 py 启动器', () => {
  assert.equal(pythonFor('win32'), 'py')
  assert.equal(pythonFor('linux'), 'python3')
  assert.equal(pythonFor('darwin'), 'python3')
})

test('vision：OCR 缺 tesseract 换成中文提示，其余错误原样返回', () => {
  const raw = { ok: false, error: "FileNotFoundError: [Errno 2] No such file or directory: 'tesseract'" }
  const fixed = normalizeVisionError({ op: 'ocr' }, raw)
  assert.equal(fixed.ok, false)
  assert.equal(fixed.error, 'tesseract 未安装，请安装后重试')
  assert.equal(fixed.missingTesseract, true)
  assert.notEqual(fixed, raw) // 不原地改驱动返回对象
  // 不是 OCR、或不是 tesseract 缺失：原样
  assert.equal(normalizeVisionError({ op: 'diff' }, raw), raw)
  const other = { ok: false, error: 'FileNotFoundError: pillow missing' }
  assert.equal(normalizeVisionError({ op: 'ocr' }, other), other)
})

// ------------------------------------------------------------------ backup

test('backup：tar 缺失时给明确中文原因，createBackup/restoreBackup 入口早退', async () => {
  resetTarProbe()
  const good = await probeTar({ run: async () => ({ ok: true, code: 0, stdout: 'bsdtar 3.5' }) })
  assert.deepEqual(good, { ok: true })
  resetTarProbe()
  const missing = await probeTar({ run: async () => ({ ok: false, code: 'ENOENT', stdout: '', stderr: 'spawn tar ENOENT' }) })
  assert.deepEqual(missing, { ok: false, reason: TAR_MISSING_REASON })
  // 结果模块级缓存：第二次即使注入成功的 run 也拿到缓存的失败结果
  const cached = await probeTar({ run: async () => ({ ok: true }) })
  assert.deepEqual(cached, missing)

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-win-backup-'))
  try {
    const made = await createBackup(root)
    assert.equal(made.ok, false)
    assert.equal(made.reason, TAR_MISSING_REASON)
    const restored = await restoreBackup(root, path.join(root, 'missing.tar.gz'))
    assert.equal(restored.ok, false)
    assert.equal(restored.reason, TAR_MISSING_REASON)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    resetTarProbe()
  }
})

// ------------------------------------------------------------------ browser

test('browser：win32 按 PATHEXT 沿 PATH 解析启动名', () => {
  const hit = String.raw`C:\Program Files\Edge\msedge.EXE`
  const statImpl = (p) => {
    if (p === hit) return { isFile: () => true }
    throw new Error('ENOENT: ' + p)
  }
  const found = findBrowserExecutable({
    platform: 'win32',
    candidates: [],
    pathNames: ['msedge'],
    pathEnv: String.raw`C:\Tools;C:\Program Files\Edge`,
    pathExt: '.EXE;.CMD',
    statImpl,
  })
  assert.equal(found, hit)
})

test('browser：win32 找不到返回 null；POSIX 解析保持原样', () => {
  const missing = findBrowserExecutable({
    platform: 'win32',
    candidates: [],
    pathNames: ['msedge'],
    pathEnv: String.raw`C:\Tools`,
    pathExt: '.EXE',
    statImpl: () => ({ isFile: () => false }),
  })
  assert.equal(missing, null)

  const statImpl = (p) => {
    if (p === '/usr/bin/msedge') return { isFile: () => true }
    throw new Error('ENOENT: ' + p)
  }
  const linux = findBrowserExecutable({
    platform: 'linux',
    candidates: [],
    pathNames: ['msedge'],
    pathEnv: '/usr/bin:/bin',
    statImpl,
  })
  assert.equal(linux, '/usr/bin/msedge')
})
