/**
 * 能力增强接线验收：pdsh_ui_studio 工具与 config.save 白名单真的通电。
 * 默认关、默认不截图；打开后结构化规格 → HTML → 静态/DOM 验证闭环。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { DEFAULT_CONFIG } from '../host/core.js'
import { createHandler, createTools } from '../host/surface.js'
import { authorizeProject } from '../host/project.js'
import { cleanupAll, isolateHome, makeRepo } from './helpers.mjs'

const ctx = { logger: { warn() {}, info() {} } }
let handler
let root

before(async () => {
  await isolateHome()
  handler = createHandler(ctx, {})
  const repo = await makeRepo({ name: 'ui-studio-wiring' })
  root = repo.root
  await authorizeProject(root)
})
after(cleanupAll)

async function api(action, { method = 'GET', body } = {}) {
  const qs = new URLSearchParams({ action })
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = `/pdsh/api?${qs.toString()}`
  req.headers = { host: '127.0.0.1:5544' }
  const captured = { status: 0, text: '' }
  const res = {
    writeHead(status) { captured.status = status },
    end(text) { captured.text = text ?? '' },
  }
  await handler(req, res)
  captured.json = captured.text ? JSON.parse(captured.text) : undefined
  return captured
}

async function tool(args) {
  const definition = createTools(ctx).find((item) => item.name === 'pdsh_ui_studio')
  assert.ok(definition, 'pdsh_ui_studio 已注册')
  return JSON.parse(await definition.execute(args, {}))
}

const SPEC = {
  title: '登录页',
  nodes: [
    { tag: 'h1', text: '登录' },
    { tag: 'label', attrs: { for: 'user' }, text: '用户名' },
    { tag: 'input', attrs: { id: 'user' } },
    { tag: 'button', text: '提交' },
  ],
}

describe('pdsh_ui_studio', () => {
  test('默认关：build 拒绝并指路设置页', async () => {
    const status = await tool({ action: 'status', root })
    assert.equal(status.ok, true)
    assert.equal(status.enabled, false)
    assert.equal(status.dom, false)
    assert.equal(status.targets.length, 4)
    assert.equal(status.screenshot, false)
    const built = await tool({ action: 'build', root, spec: SPEC })
    assert.equal(built.ok, false)
    assert.match(built.reason, /uiStudioEnabled=false/)
  })

  test('config.save 白名单接收 uiStudioEnabled / uiStudioDom', async () => {
    const saved = await api('config.save', { method: 'POST', body: { root, uiStudioEnabled: true, uiStudioDom: false } })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.ok, true)
    assert.deepEqual(saved.json.rejected, [])
    assert.equal(saved.json.config.uiStudioEnabled, true)
    assert.equal(DEFAULT_CONFIG.uiStudioEnabled, false)
  })

  test('构建：结构化规格 → 完整 HTML + 检查项，零截图', async () => {
    const built = await tool({ action: 'build', root, spec: SPEC })
    assert.equal(built.ok, true)
    assert.ok(built.html.startsWith('<!doctype html>'))
    assert.equal(built.document, built.html)
    assert.equal(built.screenshot, false)
    assert.equal(built.dom, null)
    assert.equal(built.aesthetic.enabled, true)
    assert.equal(built.aesthetic.skill, 'prompts/ui-design/INDEX.md')
    assert.equal(built.aesthetic.skills, 18)
    assert.ok(built.checks.some((c) => c.name === 'aesthetic_template'))
    assert.ok(built.checks.some((c) => c.name === 'web_guidelines'))
    assert.ok(built.errors.length === 0)
    assert.ok(built.checks.every((c) => c.passed))
  })

  test('验证：坏规格被静态规则拦下，不需要浏览器', async () => {
    const checked = await tool({ action: 'verify', root, spec: { nodes: [{ tag: 'button' }, { tag: 'img' }] } })
    assert.equal(checked.ok, false)
    const kinds = checked.errors.map((e) => e.check)
    assert.ok(kinds.includes('button_label'))
    assert.ok(kinds.includes('image_alt'))
    assert.equal(checked.screenshot, false)
  })

  test('显式 dom=true 但无 CDP 时如实报错，不静默降级', async () => {
    const checked = await tool({ action: 'verify', root, spec: SPEC, dom: true, port: 1 })
    assert.equal(checked.ok, false)
    assert.match(checked.reason, /连不上 CDP/)
  })

  test('同一份规格可出多端：qml / flutter / tkinter 与 html 共用静态检查', async () => {
    for (const [render, language, marker] of [
      ['qml', 'qml', 'QtQuick'],
      ['flutter', 'dart', 'flutter/material.dart'],
      ['tkinter', 'python', 'tkinter'],
    ]) {
      const built = await tool({ action: 'build', root, spec: SPEC, render })
      assert.equal(built.ok, true, `${render} 构建通过`)
      assert.equal(built.target, render)
      assert.equal(built.language, language)
      assert.equal(built.dom, null, `${render} 没有 CDP DOM 探针`)
      assert.equal(built.screenshot, false)
      assert.match(built.code, new RegExp(marker))
      assert.ok(built.warnings.some((w) => w.check === 'live_dom_unavailable'))
    }
    const status = await tool({ action: 'status', root })
    assert.deepEqual(status.targets, ['html', 'qml', 'flutter', 'tkinter'])
  })

  test('未知目标明确报错并列出可用目标', async () => {
    const bad = await tool({ action: 'build', root, spec: SPEC, render: 'swing' })
    assert.equal(bad.ok, false)
    assert.ok(bad.errors.some((e) => e.code === 'unknown_target'))
  })

  test('审美增强：识别 AI 模板脸只给 warning，不判失败', async () => {
    const template = {
      theme: { bg: '#F4F1EA', fg: '#111827', primary: '#c96a4a', font: 'Georgia, serif' },
      nodes: [{ tag: 'h1', text: '标题' }, { tag: 'button', text: '开始' }],
    }
    const built = await tool({ action: 'build', root, spec: template })
    assert.equal(built.ok, true)
    const warn = built.warnings.find((w) => w.check === 'aesthetic_template')
    assert.ok(warn, '模板脸给了审美提醒')
    assert.match(warn.message, /米白底/)
    assert.equal(built.checks.find((c) => c.name === 'aesthetic_template').passed, false)
  })

  test('uiStudioAesthetic 可经 config.save 关掉', async () => {
    const saved = await api('config.save', { method: 'POST', body: { root, uiStudioAesthetic: false } })
    assert.deepEqual(saved.json.rejected, [])
    const built = await tool({ action: 'build', root, spec: SPEC })
    assert.equal(built.aesthetic, null)
    await api('config.save', { method: 'POST', body: { root, uiStudioAesthetic: true } })
  })

  test('审美增强：web-design-guidelines 子集识别 img 缺尺寸，只提醒不拦', async () => {
    const built = await tool({ action: 'build', root, spec: { nodes: [{ tag: 'img', attrs: { alt: '图', src: 'https://example.com/a.png' } }] } })
    assert.equal(built.ok, true)
    assert.ok(built.warnings.some((w) => w.check === 'web_guidelines'))
  })

  test('18 份审美 skill 索引与正文都在包里', async () => {
    const fs = await import('node:fs/promises')
    const idx = await fs.readFile('prompts/ui-design/INDEX.md', 'utf8')
    assert.match(idx, /18 份/)
    for (const name of ['frontend-design', 'web-design-guidelines', 'impeccable', 'apple-design', 'taste-skill', 'taste-copywriting', 'ui-ux-pro-max', 'design-system']) {
      const body = await fs.readFile('prompts/ui-design/' + name + '.md', 'utf8')
      assert.ok(body.length > 200, name + ' 正文非空')
    }
  })

  test('status 报运行时可用性；runtime=true 时真跑目标工具链', async () => {
    const status = await tool({ action: 'status', root })
    assert.ok(status.runtime, 'status 带 runtime 可用性')
    for (const target of ['html', 'qml', 'flutter', 'tkinter']) {
      assert.equal(typeof status.runtime[target].available, 'boolean')
    }
    const qml = await tool({ action: 'build', root, spec: SPEC, render: 'qml', runtime: true })
    assert.equal(qml.ok, true)
    assert.ok(qml.runtime, 'runtime 结果回传')
    if (status.runtime.qml.available) {
      assert.equal(qml.runtime.status, 'passed', JSON.stringify(qml.runtime))
      assert.ok(qml.runtime.checks.some((c) => c.name === 'qmllint'))
    }
    assert.equal(qml.screenshot, false, '真跑运行时也不截图')
    const py = await tool({ action: 'build', root, spec: SPEC, render: 'tkinter', runtime: true })
    if (status.runtime.tkinter.available) assert.equal(py.runtime.status, 'passed', JSON.stringify(py.runtime))
    const flutter = await tool({ action: 'build', root, spec: SPEC, render: 'flutter', runtime: true })
    if (!status.runtime.flutter.available) {
      assert.equal(flutter.runtime.status, 'unavailable', '缺 Dart SDK 绝不说通过')
      assert.match(flutter.runtime.reason, /Dart SDK/)
    }
  })

  test('不传 runtime 时不跑工具链（默认零外部进程）', async () => {
    const built = await tool({ action: 'build', root, spec: SPEC, render: 'qml' })
    assert.equal(built.runtime, null)
  })
})
