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
  approvalTier,
  createMissGuard,
  desktopPrecheck,
  linuxAtspiAction,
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

test('优先级 脚本 > 静默 > 抢占：invoke/纯 atspi steps 是脚本，坐标步/窗口操作是抢占', () => {
  assert.equal(approvalTier({ op: 'atspi', app: 'edge' }), 'script')
  assert.equal(approvalTier({ op: 'cursor' }), 'script')
  assert.equal(approvalTier({ op: 'probe' }), 'silent')
  assert.equal(approvalTier({ op: 'click', x: 1, y: 2 }), 'preemptive')
  assert.equal(approvalTier({ op: 'activate', id: 'x' }), 'preemptive')
  assert.equal(approvalTier({ op: 'key', keys: 'Return' }), 'preemptive')
  assert.equal(approvalTier({ op: 'steps', steps: [{ op: 'atspi', app: 'edge' }, { op: 'atspi', app: 'edge' }] }), 'script')
  assert.equal(approvalTier({ op: 'steps', steps: [{ op: 'atspi', app: 'edge' }, { op: 'click', x: 1, y: 2 }] }), 'preemptive')
})

test('抢占型操作必须先请示：confirm 够了也不能抢，缺 userApproved 返回 needsUserApproval', async () => {
  const click = await linuxInput({ op: 'click', x: 1, y: 2 }, { confirm: true })
  assert.equal(click.ok, false)
  assert.equal(click.needsUserApproval, true)
  assert.equal(click.tier, 'preemptive')
  assert.match(click.error, /userApproved/)
  const mixed = await linuxInput({ op: 'steps', steps: [{ op: 'click', x: 1, y: 2 }] }, { confirm: true })
  assert.equal(mixed.needsUserApproval, true)
  // 纯脚本步骤不带 userApproved 不该被闸门拦——它会在 runDriver 阶段因假 python 失败，
  // 但绝不能返回 needsUserApproval。
  const script = await linuxInput({ op: 'steps', steps: [{ op: 'atspi', app: 'edge' }] }, { confirm: true, python: 'definitely-not-a-python' })
  assert.equal(script.needsUserApproval, undefined, '脚本步骤不该要 userApproved')
  assert.match(script.error, /no python|ENOENT/)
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

// ---------------------------------------------------------------------------
// 截图预检（desktopPrecheck）+ 连续 miss 计数（createMissGuard）。
//
// 回归：用户切到别的虚拟桌面后，全屏截图里没有目标窗口，模型判定「没看清」
// 再截一次——盲截循环，每一轮都起 spectacle + 占槽位 + 一次模型往返，反复
// 打断用户。预检把「目标在哪个桌面」变成确定性事实；miss 计数连 2 次就升级
// 成 needDecision 停下等人，不给第三次盲截的机会。
// ---------------------------------------------------------------------------

const wins = [
  { id: 'A', title: '终端', class: 'konsole', desktop: 1, active: true, minimized: false },
  { id: 'B', title: 'Firefox', class: 'firefox', desktop: 2, active: false, minimized: false },
  { id: 'C', title: '编辑器', class: 'kate', desktop: 0, active: false, minimized: false },
]

test('desktopPrecheck: 目标与当前同桌面 → 放行', () => {
  const pre = desktopPrecheck(wins, { id: 'A' })
  assert.equal(pre.ok, true)
  assert.equal(pre.target.id, 'A')
  assert.equal(pre.currentDesktop, 1)
})

test('desktopPrecheck: 目标在别的桌面 → blocked，错误里带两个桌面号', () => {
  const pre = desktopPrecheck(wins, { id: 'B' })
  assert.equal(pre.ok, false)
  assert.equal(pre.blocked, true)
  assert.equal(pre.targetDesktop, 2)
  assert.equal(pre.currentDesktop, 1)
  assert.match(pre.error, /虚拟桌面 2/)
  assert.match(pre.error, /桌面 1/)
  assert.match(pre.error, /不要重截/)
})

test('desktopPrecheck: 目标在所有桌面（desktop 0）→ 放行', () => {
  const pre = desktopPrecheck(wins, { id: 'C' })
  assert.equal(pre.ok, true)
})

test('desktopPrecheck: desktop 未知（null）→ 放行，不因数据缺失拦任务', () => {
  const stale = [{ id: 'A', title: '终端', desktop: null, active: true }, { id: 'B', title: 'Firefox', desktop: null, active: false }]
  assert.equal(desktopPrecheck(stale, { id: 'B' }).ok, true)
})

test('desktopPrecheck: 目标不存在 → no-target（窗口关了/名字错了）', () => {
  const pre = desktopPrecheck(wins, { title: '不存在' })
  assert.equal(pre.ok, false)
  assert.equal(pre.reason, 'no-target')
  assert.equal(pre.blocked, undefined)
})

test('desktopPrecheck: 没有活动窗口 → currentDesktop 未知，放行', () => {
  const noActive = [{ id: 'A', title: '终端', desktop: 3, active: false }]
  assert.equal(desktopPrecheck(noActive, { id: 'A' }).ok, true)
})

test('createMissGuard: 连 2 次 blocked，成功后清零', () => {
  const guard = createMissGuard(2)
  assert.deepEqual(guard.hit('k1'), { hits: 1, blocked: false })
  assert.deepEqual(guard.hit('k1'), { hits: 2, blocked: true })
  // 换目标不连带
  assert.deepEqual(guard.hit('k2'), { hits: 1, blocked: false })
  // 清零后重新计数
  guard.clear('k1')
  assert.deepEqual(guard.hit('k1'), { hits: 1, blocked: false })
})

test('createMissGuard: limit 边界（1 = 第一次就停）', () => {
  const guard = createMissGuard(1)
  assert.deepEqual(guard.hit('k'), { hits: 1, blocked: true })
})

// ---------------------------------------------------------------------------
// 脚本优先（slice 2）：AT-SPI doAction 走写闸门，参数透传给输入驱动。
// 真机验证（do_action 真能触发应用动作、不碰物理输入）不进单测——需要带桌面的
// Linux；本机已实测：win.toggle-command-palette 两次 invoke 均 ok=true result=true。
// ---------------------------------------------------------------------------

test('linuxAtspiAction: 没有 confirm 就拒绝，不 spawn 驱动', async () => {
  const result = await linuxAtspiAction({ app: 'edge', role: 'frame', name: '保存' }, { confirm: false })
  assert.equal(result.ok, false)
  assert.equal(result.needsConfirm, true)
  assert.match(result.error, /confirm:true/)
})

test('linuxAtspiAction: op=atspi 与查找参数原样透传给输入驱动', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-atspi-'))
  const fake = path.join(dir, 'fake-input.py')
  await fs.writeFile(fake, [
    'import sys, json',
    'req=json.loads(sys.stdin.readline())',
    'print(json.dumps({"ok": True, "op": req["op"], "app": req.get("app"), "role": req.get("role"), "name": req.get("name"), "action": req.get("action")}))',
  ].join('\n'))
  const result = await linuxAtspiAction({ app: 'edge', role: 'push button', name: '保存', action: 'doDefault' }, { confirm: true, driver: fake, python: 'python3' })
  assert.equal(result.ok, true)
  assert.equal(result.op, 'atspi')
  assert.equal(result.app, 'edge')
  assert.equal(result.role, 'push button')
  assert.equal(result.name, '保存')
  assert.equal(result.action, 'doDefault')
})

// ---------------------------------------------------------------------------
// 事件驱动（slice 3）：wait 的参数透传。真机验证（waitWindow 命中/超时、
// waitEvent 需要桌面开辅助事件广播）不进单测——本机实测：waitWindow 命中
// waitedMs≈33ms、超时路径 timedOut=true；waitEvent 在未开 QT_ACCESSIBILITY
// 的桌面上注册成功但事件总线为空，如实超时返回。
// ---------------------------------------------------------------------------

test('wait: 主路径 waitWindow 参数透传，成功带 status=done', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-wait-'))
  const fake = path.join(dir, 'fake-driver.py')
  await fs.writeFile(fake, [
    'import sys, json',
    'req=json.loads(sys.stdin.readline())',
    'print(json.dumps({"ok": True, "window": {"title": req.get("title"), "class": req.get("app")}, "waitedMs": 42}))',
  ].join('\n'))
  const result = await runDriver({ driver: fake, request: { op: 'waitWindow', title: '终端', app: 'konsole', timeoutMs: 4000 }, python: 'python3' })
  assert.equal(result.ok, true)
  assert.equal(result.window.title, '终端')
  assert.equal(result.window.class, 'konsole')
  assert.equal(result.waitedMs, 42)
})

test('desktopPrecheck 的 blocked 与 missGuard 的 needDecision 是两个不同升级档', () => {
  // blocked：第一次截不到，如实报告两个桌面号
  const pre = desktopPrecheck(wins, { id: 'B' })
  assert.equal(pre.blocked, true)
  assert.equal(pre.needDecision, undefined)
  // needDecision：连 2 次（guard 层的升级，不带 needDecision 的预检结果不会触发）
  const guard = createMissGuard(2)
  guard.hit('x')
  assert.equal(guard.hit('x').blocked, true)
})

test('linuxInput steps: burst 序列原样透传（fake driver）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-steps-'))
  const fake = path.join(dir, 'fake-steps.py')
  await fs.writeFile(fake, [
    'import sys, json',
    'req=json.loads(sys.stdin.readline())',
    'print(json.dumps({"ok": True, "op": req["op"], "count": len(req["steps"]), "ops": [s.get("op") for s in req["steps"]]}))',
  ].join('\n'))
  const result = await linuxInput({
    op: 'steps',
    steps: [
      { op: 'invoke', app: 'edge', role: 'push button', name: '保存' },
      { op: 'click', x: 100, y: 200 },
      { op: 'key', keys: 'ctrl+s' },
    ],
  }, { confirm: true, userApproved: true, driver: fake, python: 'python3' })
  assert.equal(result.ok, true)
  assert.equal(result.count, 3)
  assert.deepEqual(result.ops, ['invoke', 'click', 'key'])
})
