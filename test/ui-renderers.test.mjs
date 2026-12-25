/**
 * host/ui-renderers.js：框架中立多目标渲染与验证。
 * 覆盖 4 个目标的代码生成、中文与转义、语义映射、静态检查共用、
 * HTML DOM 探针、非 HTML 的 live_dom_unavailable 警告与零截图。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

import { RENDER_TARGETS, renderTarget, verifyTarget } from '../host/ui-renderers.js'
import { normalizeSpec, validateSpec, buildProbeExpression } from '../host/ui-studio.js'

/** 含中文、引号与危险字符的丰富规格。 */
function richSpec(overrides = {}) {
  return {
    title: '中文 标题 & <tag>',
    lang: 'zh-CN',
    viewport: { width: 900, height: 600 },
    theme: { primary: '#2563eb', bg: '#ffffff', fg: '#111827' },
    nodes: [
      { tag: 'h1', text: '你好 <世界> & "引号"' },
      { tag: 'div', style: { padding: 12, margin: 4, backgroundColor: '#f3f4f6', borderRadius: 6 }, children: [
        { tag: 'label', text: '姓名', attrs: { for: 'name' } },
        { tag: 'input', attrs: { id: 'name', 'aria-label': '姓名', placeholder: "输入'内容'" } },
        { tag: 'textarea', attrs: { 'aria-label': '备注', value: '默认文本' } },
        { tag: 'button', text: "点'击 $x", style: { fontSize: 14, padding: 8 } },
        { tag: 'a', text: '链接', attrs: { href: 'https://example.com' } },
        { tag: 'img', attrs: { src: 'https://example.com/a.png', alt: '示例 图片' } },
        { tag: 'p', text: '中文正文' },
        { tag: 'ul', children: [{ tag: 'li', text: '第一项' }] },
      ] },
      { tag: 'hr' },
    ],
    ...overrides,
  }
}

const DOM_STUB = Object.freeze({
  url: '',
  title: 'stub',
  lang: 'zh-CN',
  total: 4,
  duplicateIds: [],
  buttonsWithoutLabel: [],
  inputsWithoutLabel: [],
  imagesWithoutAlt: [],
  overflow: null,
  focusable: 2,
  smallText: [],
  lowContrast: [],
  viewport: { width: 900, height: 600 },
})

describe('RENDER_TARGETS / renderTarget', () => {
  test('导出四目标常量且各自可渲染，code === document、stats 一致', () => {
    assert.deepEqual([...RENDER_TARGETS], ['html', 'qml', 'flutter', 'tkinter'])
    const spec = normalizeSpec(richSpec()).spec
    for (const target of RENDER_TARGETS) {
      const result = renderTarget(spec, target)
      assert.equal(result.ok, true, target)
      assert.equal(result.target, target)
      assert.ok(typeof result.language === 'string' && result.language)
      assert.equal(typeof result.code, 'string')
      assert.equal(result.code, result.document)
      assert.deepEqual(result.errors, [])
      assert.ok(result.stats.nodes > 0 && result.stats.maxDepth >= 2 && result.stats.textChars > 0)
    }
  })

  test('html 委托 renderHtml，返回完整文档与 stats', () => {
    const result = renderTarget(normalizeSpec(richSpec()).spec, 'html')
    assert.equal(result.language, 'html')
    assert.match(result.code, /^<!doctype html>/)
    assert.match(result.code, /你好 &lt;世界&gt; &amp; &quot;引号&quot;/)
    assert.equal(result.stats.nodes, 12)
  })

  test('qml：双 import、ApplicationWindow、语义映射、样式与字符串安全转义', () => {
    const result = renderTarget(richSpec(), 'qml')
    assert.equal(result.ok, true)
    const { code } = result
    assert.match(code, /^import QtQuick 2\.15\nimport QtQuick\.Controls 2\.15/)
    assert.match(code, /ApplicationWindow \{/)
    assert.match(code, /objectName: "name"/)
    assert.match(code, /TextField \{/)
    assert.match(code, /TextArea \{/)
    assert.match(code, /Button \{/)
    assert.match(code, /Image \{/)
    assert.match(code, /Label \{/)
    assert.match(code, /font\.pixelSize: 14/)
    assert.match(code, /radius: 6/)
    assert.match(code, /padding: 8/)
    assert.match(code, /Rectangle \{ anchors\.fill: parent; color: "#f3f4f6"; radius: 6 \}/)
    assert.match(code, /"你好 <世界> & \\"引号\\""/)
    assert.ok(!code.includes('undefined'))
  })

  test('flutter：MaterialApp/Scaffold、语义映射、Dart 单引号转义与非 http(s) 图片跳过', () => {
    const result = renderTarget(richSpec({
      nodes: [
        { tag: 'h1', text: '中文 $title' },
        { tag: 'button', text: "点'击 \\n" },
        { tag: 'input', attrs: { 'aria-label': '姓名' } },
        { tag: 'a', text: '链接', attrs: { href: 'https://example.com' } },
        { tag: 'img', attrs: { src: 'https://example.com/a.png', alt: '网络图' } },
        { tag: 'img', attrs: { src: 'assets/local.png', alt: '本地' } },
        { tag: 'div', style: { padding: 12, margin: 4, backgroundColor: '#f3f4f6', borderRadius: 6 }, children: [{ tag: 'p', text: '正文' }] },
      ],
    }), 'flutter')
    assert.equal(result.ok, true)
    assert.equal(result.language, 'dart')
    const { code } = result
    assert.match(code, /import 'package:flutter\/material\.dart';/)
    assert.match(code, /MaterialApp\(/)
    assert.match(code, /Scaffold\(/)
    assert.match(code, /ElevatedButton\(/)
    assert.match(code, /TextButton\(/)
    assert.match(code, /TextField\(/)
    assert.match(code, /Container\(/)
    assert.match(code, /EdgeInsets\.all\(12\)/)
    assert.match(code, /BorderRadius\.circular\(6\)/)
    assert.match(code, /fontSize: 28/)
    assert.match(code, /'中文 \\\$title'/)
    assert.match(code, /'点\\'击 \\\\n'/)
    assert.match(code, /跳过非 http\(s\) 图片源/)
    assert.match(code, /Image\.network\('https:\/\/example\.com\/a\.png', fit: BoxFit\.contain\)/)
  })

  test('tkinter：Tk/ttk、pack、样式映射、Python 布尔字面量与字符串转义', () => {
    const result = renderTarget(richSpec({
      nodes: [
        { tag: 'h1', text: "中文 '引号'" },
        { tag: 'button', text: '提交', attrs: { disabled: true } },
        { tag: 'input', attrs: { 'aria-label': '姓名', value: '张三' } },
        { tag: 'a', text: '链接', attrs: { href: 'https://example.com' } },
        { tag: 'img', attrs: { src: 'https://example.com/a.png', alt: '图' } },
        { tag: 'div', style: { padding: 12, margin: 4 }, children: [{ tag: 'p', text: '正文' }] },
      ],
    }), 'tkinter')
    assert.equal(result.ok, true)
    assert.equal(result.language, 'python')
    const { code } = result
    assert.match(code, /import tkinter as tk\nfrom tkinter import ttk/)
    assert.match(code, /tk\.Tk\(\)/)
    assert.match(code, /ttk\.Button\(/)
    assert.match(code, /ttk\.Entry\(/)
    assert.match(code, /ttk\.Label\(/)
    assert.match(code, /tk\.Label\(/)
    assert.match(code, /ttk\.Frame\(/)
    assert.match(code, /\.pack\(/)
    assert.match(code, /padx=12, pady=12/)
    assert.match(code, /"state": "disabled"|state="disabled"/)
    assert.match(code, /# src: https:\/\/example\.com\/a\.png/)
    assert.match(code, /"提交"/)
    assert.ok(!/\btrue\b|\bfalse\b|\bnull\b/.test(code))
  })

  test('未知目标报错 unknown_target 并列出可用目标', () => {
    const result = renderTarget({ nodes: [] }, 'swiftui')
    assert.equal(result.ok, false)
    assert.equal(result.code, null)
    assert.equal(result.document, null)
    assert.deepEqual(result.errors.map((e) => e.code), ['unknown_target'])
    assert.match(result.errors[0].message, /html, qml, flutter, tkinter/)
  })

  test('原始坏规格被 renderTarget 拦下', () => {
    const result = renderTarget({ nodes: [{ tag: 'script' }] }, 'qml')
    assert.equal(result.ok, false)
    assert.equal(result.errors[0].code, 'tag_not_allowed')
  })
})

describe('verifyTarget', () => {
  test('四目标共用 validateSpec 静态检查（重复 id 与缺 alt 在所有目标都判失败）', async () => {
    const bad = {
      nodes: [
        { tag: 'img', attrs: { id: 'dup', src: 'https://example.com/a.png' } },
        { tag: 'p', text: '重复', attrs: { id: 'dup' } },
      ],
    }
    const expected = validateSpec(normalizeSpec(bad).spec)
    for (const target of RENDER_TARGETS) {
      const result = await verifyTarget(bad, { target })
      assert.equal(result.ok, false, target)
      assert.equal(result.target, target)
      assert.equal(result.screenshot, false)
      assert.equal(result.code, result.document)
      assert.deepEqual(result.stats, renderTarget(normalizeSpec(bad).spec, target).stats)
      const names = result.checks.map((c) => c.name)
      for (const check of expected.checks) {
        assert.ok(names.includes(check.name), `${target} 缺少检查 ${check.name}`)
        const merged = result.checks.find((c) => c.name === check.name)
        assert.equal(merged.passed, check.passed, `${target} 的 ${check.name}`)
      }
      assert.ok(result.errors.some((e) => e.check === 'duplicate_ids'), target)
      assert.ok(result.errors.some((e) => e.check === 'image_alt'), target)
    }
  })

  test('HTML 目标在 evaluate 桩下走 verifyDom，结果进入 dom/checks', async () => {
    let called = 0
    let probeText = ''
    const evaluate = async (expression) => {
      called += 1
      probeText = String(expression)
      // 桩模拟一次真实 DOM 探针发现无标签按钮
      return { ...DOM_STUB, buttonsWithoutLabel: [{ tag: 'button', id: 'b1' }] }
    }
    const result = await verifyTarget(richSpec(), { target: 'html', evaluate })
    assert.equal(result.ok, false)
    assert.equal(called, 1)
    assert.equal(probeText, buildProbeExpression())
    assert.ok(result.dom)
    assert.equal(result.dom.buttonsWithoutLabel.length, 1)
    assert.ok(result.errors.some((e) => e.check === 'button_label' && e.source === 'dom'))
    assert.equal(result.checks.find((c) => c.name === 'button_label').passed, false)
    assert.equal(result.screenshot, false)
    assert.ok(!result.warnings.some((w) => w.check === 'live_dom_unavailable'))
  })

  test('HTML 目标 evaluate 返回干净 dom 时 ok=true，且不触发 live_dom_unavailable', async () => {
    const result = await verifyTarget(richSpec(), { target: 'html', evaluate: async () => DOM_STUB })
    assert.equal(result.ok, true)
    assert.deepEqual(result.dom, DOM_STUB)
    assert.equal(result.screenshot, false)
    assert.ok(!result.warnings.some((w) => w.check === 'live_dom_unavailable'))
  })

  test('非 HTML 目标 dom=null 且带 live_dom_unavailable 警告（不判失败）', async () => {
    let called = 0
    for (const target of ['qml', 'flutter', 'tkinter']) {
      const result = await verifyTarget(richSpec(), { target, evaluate: async () => { called += 1; return DOM_STUB } })
      assert.equal(result.ok, true, target)
      assert.equal(result.dom, null, target)
      assert.equal(result.screenshot, false, target)
      assert.ok(result.warnings.some((w) => w.check === 'live_dom_unavailable'
        && w.message === '当前目标没有 CDP DOM 探针，只做结构化静态验证；仍然不截图'), target)
    }
    assert.equal(called, 0)
  })

  test('normalizeSpec 失败返回全空结果', async () => {
    const result = await verifyTarget('{bad json', { target: 'qml' })
    assert.equal(result.ok, false)
    assert.equal(result.target, 'qml')
    assert.equal(result.language, null)
    assert.equal(result.code, null)
    assert.equal(result.document, null)
    assert.equal(result.spec, null)
    assert.equal(result.stats, null)
    assert.equal(result.dom, null)
    assert.equal(result.screenshot, false)
    assert.deepEqual(result.warnings, [])
    assert.deepEqual(result.checks, [])
    assert.equal(result.errors[0].code, 'invalid_json')
  })

  test('renderTarget 未知目标在 verifyTarget 中同样报错', async () => {
    const result = await verifyTarget(richSpec(), { target: 'vue' })
    assert.equal(result.ok, false)
    assert.equal(result.errors[0].code, 'unknown_target')
    assert.equal(result.screenshot, false)
  })

  test('零截图：模块不引用截图/OCR，verifyTarget 恒 screenshot:false', () => {
    const source = execFileSync('node', ['-e',
      "import('node:fs').then(fs=>console.log(fs.readFileSync('host/ui-renderers.js','utf8')))",
    ], { encoding: 'utf8' })
    assert.ok(!/\b(screenshot|captureScreen|ocr|tesseract|pdsh_vision)\b/i.test(source.replace(/screenshot: false|仍然不截图|默认不截图|只做结构化静态验证；仍然不截图/g, '')))
    assert.match(source, /^import \{[\s\S]*\} from '\.\/ui-studio\.js'/m)
    const imports = [...source.matchAll(/^import .*$/gm)]
    assert.equal(imports.length, 1)
  })
})
