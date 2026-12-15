/**
 * Linux 桌面驱动：纯函数（pickWindow / 摘要 / 闸门）+ 驱动协议（假驱动脚本）。
 *
 * 真机验证（KWin EIS、AT-SPI、spectacle）不放进单测——那需要一台带桌面的 Linux，
 * CI 没有。这里用「假 python 驱动」验证 Node 层的协议与闸门：不确认就拒绝、
 * 驱动超时/坏输出/缺解释器时给 ok:false 而不是抛。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  LINUX_READ_OPS,
  LINUX_WRITE_OPS,
  linuxDesktopSummary,
  linuxInput,
  pickWindow,
  runDriver,
  screenshotArgs,
} from '../host/linux-desktop.js'

test('pickWindow: id exact, title/class substring, prefers non-minimized', () => {
  const windows = [
    { id: 'A', title: '终端 - bash', class: 'konsole', minimized: true },
    { id: 'B', title: '终端 — 设置', class: 'konsole', minimized: false },
    { id: 'C', title: 'Firefox', class: 'firefox', minimized: false },
  ]
  assert.equal(pickWindow(windows, { id: 'C' }).title, 'Firefox')
  assert.equal(pickWindow(windows, { title: '终端' }).id, 'B', 'non-minimized wins')
  assert.equal(pickWindow(windows, { className: 'firefox' }).id, 'C')
  assert.equal(pickWindow(windows, { title: '不存在' }), null)
  assert.equal(pickWindow(null, { id: 'A' }), null)
})

test('write ops are gated: without confirm it refuses and never spawns a driver', async () => {
  const result = await linuxInput({ op: 'click', x: 1, y: 2 }, { confirm: false })
  assert.equal(result.ok, false)
  assert.equal(result.needsConfirm, true)
  assert.match(result.error, /confirm:true/)
})

test('read and write op lists are disjoint and cover the documented set', () => {
  assert.deepEqual(LINUX_READ_OPS.filter((op) => LINUX_WRITE_OPS.includes(op)), [])
  for (const op of ['click', 'key', 'type', 'scroll', 'drag', 'activate', 'close']) {
    assert.ok(LINUX_WRITE_OPS.includes(op), `${op} is a write op`)
  }
  for (const op of ['probe', 'windows', 'a11y', 'screenshot']) {
    assert.ok(LINUX_READ_OPS.includes(op), `${op} is a read op`)
  }
})

test('runDriver: a fake driver returns parsed JSON; bad output and timeout degrade to ok:false', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-desktop-driver-'))
  const good = path.join(dir, 'good.py')
  await fs.writeFile(good, 'import sys, json\nreq=json.loads(sys.stdin.readline())\nprint(json.dumps({"ok":True,"echo":req["op"]}))\n')
  assert.deepEqual(await runDriver({ driver: good, request: { op: 'probe' }, python: 'python3' }), { ok: true, echo: 'probe' })

  const bad = path.join(dir, 'bad.py')
  await fs.writeFile(bad, 'print("not json")\n')
  const badResult = await runDriver({ driver: bad, request: { op: 'probe' }, python: 'python3' })
  assert.equal(badResult.ok, false)
  assert.match(badResult.error, /non-JSON/)

  const slow = path.join(dir, 'slow.py')
  await fs.writeFile(slow, 'import time\ntime.sleep(5)\n')
  const slowResult = await runDriver({ driver: slow, request: { op: 'probe' }, python: 'python3', timeoutMs: 300 })
  assert.equal(slowResult.ok, false)
  assert.match(slowResult.error, /timed out/)

  const missing = await runDriver({ driver: good, request: { op: 'probe' }, python: 'definitely-not-a-python' })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /ENOENT|no python/)
})

test('screenshot 参数：必带 -i（不劫持用户已开的 Spectacle）+ -b/-n（不进 GUI、不弹通知）', () => {
  // 回归：spectacle 是 DBus 单实例应用。不带 -i 时 -b 截图会把请求送进用户
  // 已经开着的那个窗口并让它退出——实机验证（spectacle -s 模拟"用户已开"）：
  // 不带 -i 截图后 owner 消失，带 -i 则原实例完好。这条不许退。
  for (const mode of ['full', 'screen', 'active', 'window']) {
    const args = screenshotArgs({ mode, out: '/tmp/x.png' })
    assert.ok(args.includes('-i'), `${mode}: 必须带 -i`)
    assert.ok(args.includes('-b'), `${mode}: 后台模式，不进 GUI`)
    assert.ok(args.includes('-n'), `${mode}: 不弹通知`)
    assert.ok(args.includes('-o'), `${mode}: 写文件而不是剪贴板`)
    assert.equal(args[args.indexOf('-o') + 1], '/tmp/x.png')
  }
  assert.ok(screenshotArgs({ mode: 'full', out: 'x' }).includes('-f'))
  assert.ok(screenshotArgs({ mode: 'screen', out: 'x' }).includes('-m'))
  assert.ok(screenshotArgs({ mode: 'active', out: 'x' }).includes('-a'))
  assert.ok(screenshotArgs({ mode: 'window', out: 'x' }).includes('-a'))
})

test('probe summary names only the capabilities that exist', () => {
  assert.equal(linuxDesktopSummary(null), '')
  const text = linuxDesktopSummary({
    ok: true,
    input: 'kwin-eis+libei',
    a11y: 'atspi',
    screenshot: 'spectacle',
    capabilities: { kwin: true },
  })
  assert.match(text, /KWin/)
  assert.match(text, /libei/)
  assert.match(text, /AT-SPI/)
  assert.match(text, /spectacle/)
})
