/**
 * 目标框架的**真实运行时校验**：qmllint / PyQt6 加载 / py_compile / dart analyze。
 *
 * 这台机器上有 Qt6（qmllint 在 /usr/lib/qt6/bin）+ PyQt6，没有 Dart SDK，
 * 也没有 tkinter 模块——所以测试要覆盖三种结局：passed / failed / unavailable，
 * 并且确认「工具缺失」绝不会被说成「通过」。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { RUNTIME_TOOLS, probeRuntime, runtimeAvailability } from '../host/ui-runtime.js'
import { verifyTarget } from '../host/ui-renderers.js'

const SPEC = { title: 't', nodes: [{ tag: 'h1', text: '标题' }, { tag: 'button', text: '确定' }] }

let availability
before(async () => {
  availability = await runtimeAvailability()
})
after(() => {})

describe('runtimeAvailability', () => {
  test('四端各自报可用性与走哪条工具链', () => {
    for (const target of Object.keys(RUNTIME_TOOLS)) {
      assert.ok(availability[target], `${target} 有可用性条目`)
      assert.equal(typeof availability[target].available, 'boolean')
    }
    assert.equal(availability.html.available, true, 'HTML 永远可用（走 CDP）')
  })
})

describe('probeRuntime', () => {
  test('QML：qmllint 通过并建出根对象（本机有 Qt6 时）', async (t) => {
    if (!availability.qml.available) return t.skip('这台机器没有 qmllint')
    const rendered = await verifyTarget(SPEC, { target: 'qml' })
    const probe = await probeRuntime({ code: rendered.code, target: 'qml' })
    assert.equal(probe.status, 'passed', probe.reason + ' :: ' + JSON.stringify(probe.checks))
    assert.ok(probe.checks.some((c) => c.name === 'qmllint' && c.passed === true))
    if (availability.qml.loadable) {
      const load = probe.checks.find((c) => c.name === 'qml_load')
      assert.ok(load, '有 PyQt6 时必须真加载一次')
      assert.equal(load.passed, true, load.output)
    }
  })

  test('QML：语法错的源码被判 failed，不是 passed', async (t) => {
    if (!availability.qml.available) return t.skip('这台机器没有 qmllint')
    const probe = await probeRuntime({ code: 'import QtQuick 2.15\nApplicationWindow { this is not qml', target: 'qml' })
    assert.equal(probe.status, 'failed')
    assert.ok(probe.checks[0].output.length > 0, '失败要带工具原文')
  })

  test('tkinter：py_compile 通过（不需要 tkinter 模块）', async (t) => {
    if (!availability.tkinter.available) return t.skip('这台机器没有 python3')
    const rendered = await verifyTarget(SPEC, { target: 'tkinter' })
    const probe = await probeRuntime({ code: rendered.code, target: 'tkinter' })
    assert.equal(probe.status, 'passed', probe.reason)
    assert.equal(probe.checks[0].name, 'py_compile')
  })

  test('tkinter：Python 语法错判 failed', async (t) => {
    if (!availability.tkinter.available) return t.skip('这台机器没有 python3')
    const probe = await probeRuntime({ code: 'def broken(:\n  pass\n', target: 'tkinter' })
    assert.equal(probe.status, 'failed')
  })

  test('flutter：没有 Dart SDK 时如实报 unavailable，绝不说通过', async (t) => {
    if (availability.flutter.available) return t.skip('这台机器装了 Dart SDK，跳过缺失分支')
    const probe = await probeRuntime({ code: 'void main() {}', target: 'flutter' })
    assert.equal(probe.status, 'unavailable')
    assert.match(probe.reason, /Dart SDK/)
  })

  test('html：不启动浏览器，指向 CDP 口径', async () => {
    const probe = await probeRuntime({ code: '<!doctype html><html></html>', target: 'html' })
    assert.equal(probe.status, 'unavailable')
    assert.equal(probe.tool, 'cdp')
  })

  test('未知目标与空源码都如实报错', async () => {
    const unknown = await probeRuntime({ code: 'x', target: 'swing' })
    assert.equal(unknown.status, 'unavailable')
    assert.match(unknown.reason, /未知目标/)
    const empty = await probeRuntime({ code: '   ', target: 'qml' })
    assert.equal(empty.status, 'failed')
    assert.match(empty.reason, /源码为空/)
  })

  test('不留下临时文件', async () => {
    // 用独立 temp 根：全局 tmpdir 会被并发用例同时读写，计数断言必然抖。
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-uiruntime-case-'))
    try {
      await probeRuntime({ code: 'import QtQuick 2.15\nItem {}\n', target: 'qml', tmpRoot })
      await probeRuntime({ code: 'print(1)\n', target: 'tkinter', tmpRoot })
      assert.deepEqual(await fs.readdir(tmpRoot), [], '临时目录必须清掉')
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })
})
