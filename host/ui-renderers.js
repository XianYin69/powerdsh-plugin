/**
 * 框架中立的多目标代码渲染：结构化规格 → HTML / QML / Flutter / Tkinter。
 *
 * 只 import ./ui-studio.js；纯 ESM、零依赖、离线确定性、默认不截图。
 * 所有目标共用 normalizeSpec 的安全边界与 validateSpec 的框架中立静态检查；
 * 只有 HTML 目标在注入 evaluate 时走 CDP DOM 探针。
 */

import {
  normalizeSpec,
  renderHtml,
  validateSpec,
  verifyDom,
} from './ui-studio.js'

export const RENDER_TARGETS = Object.freeze(['html', 'qml', 'flutter', 'tkinter'])

const LANGUAGES = Object.freeze({
  html: 'html',
  qml: 'qml',
  flutter: 'dart',
  tkinter: 'python',
})

const LIVE_DOM_WARNING = Object.freeze({
  check: 'live_dom_unavailable',
  message: '当前目标没有 CDP DOM 探针，只做结构化静态验证；仍然不截图',
})

const VOID_TAGS = new Set(['img', 'hr', 'br', 'input'])

const HEADING_SIZE = Object.freeze({ h1: 28, h2: 22, h3: 18, h4: 16 })

// ---------- 通用工具 ----------

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function str(value) {
  return String(value ?? '')
}

/** 解开 normalizeSpec 对 HTML 的转义，得到目标语言要用的原始文本。 */
function unescapeHtml(value) {
  return str(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function cleanComment(value) {
  return unescapeHtml(value).replace(/[\r\n]+/g, ' ')
}

/** QML / Python 字符串：内容先解 HTML 转义，再用 JSON.stringify 安全引号化。 */
function jsonStr(value) {
  return JSON.stringify(unescapeHtml(value))
}

/** Dart 单引号字符串：转义反斜杠、单引号、控制字符与插值符 $。 */
function dartStr(value) {
  return "'" + unescapeHtml(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/\$/g, '\\$') + "'"
}

/** 包装为原样 Python 表达式（不对其加引号）。 */
function rawPy(text) {
  return { __rawPy: text }
}

/** Python 字面量：不用 JSON 的 true/false/null，一律换成 True/False/None。 */
function pyValue(value) {
  if (value && typeof value === 'object' && typeof value.__rawPy === 'string') return value.__rawPy
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (value == null) return 'None'
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return jsonStr(value)
}

function pyKwargs(entries) {
  return entries.map(([key, value]) => `${key}=${pyValue(value)}`).join(', ')
}

function numPx(value) {
  const text = str(value).trim()
  if (!/^-?\d+(?:\.\d+)?(?:px)?$/i.test(text)) return null
  const num = Number.parseFloat(text)
  return Number.isFinite(num) ? num : null
}

function parseHex(value) {
  const match = /^#([0-9a-f]+)$/i.exec(str(value).trim())
  if (!match) return null
  const hex = match[1]
  if (hex.length === 3 || hex.length === 4) {
    const expand = (part) => part + part
    return {
      r: parseInt(expand(hex[0]), 16),
      g: parseInt(expand(hex[1]), 16),
      b: parseInt(expand(hex[2]), 16),
      a: hex.length === 4 ? parseInt(expand(hex[3]), 16) / 255 : 1,
    }
  }
  if (hex.length === 6 || hex.length === 8) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
    }
  }
  return null
}

function parseRgb(value) {
  const match = /^rgba?\(\s*([^)]*)\)$/i.exec(str(value).trim())
  if (!match) return null
  const parts = match[1].split(/[,\s/]+/).filter(Boolean)
  if (parts.length < 3) return null
  const channel = (raw) => {
    const num = Number.parseFloat(raw)
    if (!Number.isFinite(num)) return null
    return Math.max(0, Math.min(255, Math.round(raw.includes('%') ? num * 2.55 : num)))
  }
  const r = channel(parts[0])
  const g = channel(parts[1])
  const b = channel(parts[2])
  if (r == null || g == null || b == null) return null
  let a = 1
  if (parts[3] != null) {
    const num = Number.parseFloat(parts[3])
    if (Number.isFinite(num)) a = parts[3].includes('%') ? num / 100 : num
  }
  return { r, g, b, a: Math.max(0, Math.min(1, a)) }
}

const NAMED_COLORS = Object.freeze({
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000',
  blue: '#0000ff', gray: '#808080', grey: '#808080', silver: '#c0c0c0',
  orange: '#ffa500', yellow: '#ffff00', purple: '#800080', teal: '#008080',
  navy: '#000080', maroon: '#800000', olive: '#808000', lime: '#00ff00',
  aqua: '#00ffff', cyan: '#00ffff', fuchsia: '#ff00ff', magenta: '#ff00ff',
})

function resolveColor(value) {
  const text = str(value).trim().toLowerCase()
  if (!text || text === 'transparent') return null
  const hex = parseHex(text)
  if (hex) return hex
  const rgb = parseRgb(text)
  if (rgb) return rgb
  return NAMED_COLORS[text] ? parseHex(NAMED_COLORS[text]) : null
}

function hexOf(color) {
  const part = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  return '#' + part(color.r) + part(color.g) + part(color.b)
}

function fontWeightBold(value) {
  const text = str(value).trim().toLowerCase()
  return text === 'bold' || text === 'bolder' || (text !== '' && Number(text) >= 600)
}

/** 与 renderHtml 的统计口径一致：text 只统计非 void 标签。 */
function specStats(nodes) {
  const counters = { nodes: 0, maxDepth: 0, textChars: 0 }
  const visit = (list, depth) => {
    for (const node of list) {
      if (!isPlainObject(node)) continue
      counters.nodes += 1
      counters.maxDepth = Math.max(counters.maxDepth, depth)
      if (node.text != null && !VOID_TAGS.has(node.tag)) {
        counters.textChars += str(node.text).length
      }
      if (Array.isArray(node.children) && node.children.length) visit(node.children, depth + 1)
    }
  }
  visit(Array.isArray(nodes) ? nodes : [], 1)
  return counters
}

// ---------- QML（Qt Quick 2.15） ----------

const QML_LABEL_TAGS = new Set([
  'label', 'text', 'h1', 'h2', 'h3', 'h4', 'p', 'span', 'strong', 'em',
  'small', 'li', 'code', 'pre', 'th', 'td', 'legend', 'option',
])
const QML_TEXT_TYPES = new Set(['Label', 'TextField', 'TextArea'])
const QML_CONTAINER_TYPES = new Set(['Item', 'Column'])

function qmlType(tag) {
  if (tag === 'button') return 'Button'
  if (tag === 'input' || tag === 'select') return 'TextField'
  if (tag === 'textarea') return 'TextArea'
  if (tag === 'img') return 'Image'
  if (tag === 'a') return 'Button'
  if (tag === 'hr') return 'Rectangle'
  if (QML_LABEL_TAGS.has(tag)) return 'Label'
  return 'Item'
}

function qmlColorLiteral(value) {
  const color = resolveColor(value)
  if (!color) return null
  if (color.a < 1) {
    const c = (n) => (n / 255).toFixed(4)
    return `Qt.rgba(${c(color.r)}, ${c(color.g)}, ${c(color.b)}, ${color.a.toFixed(4)})`
  }
  return jsonStr(hexOf(color))
}

function qmlProps(node) {
  const attrs = isPlainObject(node.attrs) ? node.attrs : {}
  const style = isPlainObject(node.style) ? node.style : {}
  const type = qmlType(node.tag)
  const props = []

  if (attrs.id) props.push(`objectName: ${jsonStr(attrs.id)}`)
  if (attrs.disabled === true) props.push('enabled: false')

  if (type === 'Rectangle') {
    props.push(`height: ${numPx(style.height) ?? 1}`)
    props.push(numPx(style.width) != null ? `width: ${numPx(style.width)}` : 'width: parent.width')
    props.push(`color: ${qmlColorLiteral(style.backgroundColor || style.background) || jsonStr('#e2e8f0')}`)
  }
  if (type === 'Image' && attrs.src) props.push(`source: ${jsonStr(attrs.src)}`)
  if (type === 'Image') {
    props.push('fillMode: Image.PreserveAspectFit')
    props.push('asynchronous: true')
  }
  if (attrs.alt) props.push(`// alt: ${cleanComment(attrs.alt)}`)

  if (QML_TEXT_TYPES.has(type)) {
    const value = type === 'TextField' && attrs.value != null ? str(attrs.value) : str(node.text ?? '')
    if (value) props.push(`text: ${jsonStr(value)}`)
    if (type === 'TextField' || type === 'TextArea') {
      if (attrs.placeholder) props.push(`placeholderText: ${jsonStr(attrs.placeholder)}`)
    }
  }
  if (type === 'Button') {
    props.push(`text: ${jsonStr(node.text ?? '')}`)
    if (node.tag === 'a') {
      props.push('flat: true')
      if (attrs.href) props.push(`onClicked: Qt.openUrlExternally(${jsonStr(attrs.href)})`)
    }
  }

  const bgLiteral = qmlColorLiteral(style.backgroundColor || style.background)
  const fgLiteral = qmlColorLiteral(style.color)
  const radius = numPx(style.borderRadius)
  const fontSize = numPx(style.fontSize)
  const bold = fontWeightBold(style.fontWeight)
  const padding = numPx(style.padding)
  const margin = numPx(style.margin)

  // 容器 Item/Column 没有 background/font 属性：样式落到子节点背景 Rectangle 上
  if (QML_CONTAINER_TYPES.has(type)) {
    const outerMargin = margin ?? padding
    if (outerMargin != null) props.push(`anchors.margins: ${outerMargin}`)
    if (bgLiteral || radius != null) {
      const inner = []
      if (bgLiteral) inner.push(`color: ${bgLiteral}`)
      if (radius != null) inner.push(`radius: ${radius}`)
      props.push(`__bgRect: Rectangle { ${inner.join('; ')} }`)
    }
  } else {
    if (type === 'Button' && (bgLiteral || radius != null)) {
      const inner = []
      if (bgLiteral) inner.push(`color: ${bgLiteral}`)
      if (radius != null) inner.push(`radius: ${radius}`)
      props.push(`background: Rectangle { ${inner.join('; ')} }`)
    } else if (type === 'Rectangle' && bgLiteral) {
      props.push(`color: ${bgLiteral}`)
    } else if (type === 'Label' && bgLiteral) {
      props.push(`color: ${bgLiteral}`)
    }
    if (type === 'Rectangle' && radius != null) props.push(`radius: ${radius}`)
    if (QML_TEXT_TYPES.has(type) && fgLiteral) props.push(`color: ${fgLiteral}`)
    if (fontSize != null && (QML_TEXT_TYPES.has(type) || type === 'Button')) props.push(`font.pixelSize: ${fontSize}`)
    if (bold && (QML_TEXT_TYPES.has(type) || type === 'Button')) props.push('font.bold: true')
    if (style.textAlign === 'center' && QML_TEXT_TYPES.has(type)) props.push('horizontalAlignment: Text.AlignHCenter')
    if (style.textAlign === 'right' && QML_TEXT_TYPES.has(type)) props.push('horizontalAlignment: Text.AlignRight')
    if (padding != null && (type === 'Button' || QML_TEXT_TYPES.has(type))) props.push(`padding: ${padding}`)
  }
  const width = numPx(style.width)
  if (width != null && type !== 'Rectangle') props.push(`width: ${width}`)
  const height = numPx(style.height)
  if (height != null && type !== 'Rectangle') props.push(`height: ${height}`)
  const opacity = numPx(style.opacity)
  if (opacity != null) props.push(`opacity: ${opacity}`)

  return props
}

function qmlNode(node, indent) {
  const pad = ' '.repeat(indent)
  const type = qmlType(node.tag)
  const props = qmlProps(node)
  const kids = Array.isArray(node.children) ? node.children : []
  const inner = []
  for (const prop of props) {
    if (prop.startsWith('__bgRect: ')) {
      const body = prop.slice(10).replace(/^Rectangle \{ (.*) \}$/, '$1')
      inner.push(`${pad}  Rectangle { anchors.fill: parent; ${body} }`)
    } else {
      inner.push(`${pad}  ${prop}`)
    }
  }
  if (type === 'Column') inner.push(`${pad}  spacing: 8`)
  for (const child of kids) inner.push(qmlNode(child, indent + 2))
  if (!inner.length) return `${pad}${type} {}`
  return [`${pad}${type} {`, ...inner, `${pad}}`].join('\n')
}

function renderQml(spec) {
  const title = spec.title || 'UI Preview'
  const viewport = spec.viewport || { width: 1280, height: 800 }
  const lines = [
    'import QtQuick 2.15',
    'import QtQuick.Controls 2.15',
    '',
    'ApplicationWindow {',
    '    visible: true',
    `    width: ${Math.round(Number(viewport.width) || 1280)}`,
    `    height: ${Math.round(Number(viewport.height) || 800)}`,
    `    title: ${jsonStr(title)}`,
    `    color: ${qmlColorLiteral(spec.theme && spec.theme.bg) || jsonStr('#ffffff')}`,
    '',
    '    Column {',
    '        anchors.fill: parent',
    '        anchors.margins: 16',
  ]
  for (const node of spec.nodes || []) lines.push(qmlNode(node, 8))
  lines.push('    }')
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

// ---------- Flutter（Dart / Material） ----------

const FLUTTER_TEXT_TAGS = new Set([
  'label', 'text', 'h1', 'h2', 'h3', 'h4', 'p', 'span', 'strong', 'em',
  'small', 'li', 'code', 'pre', 'th', 'td', 'legend', 'option',
])

function flutterColor(value) {
  const color = resolveColor(value)
  if (!color) return null
  const alpha = Math.round(color.a * 255).toString(16).padStart(2, '0')
  return `Color(0x${alpha}${hexOf(color).slice(1)})`
}

function flutterTextStyle(style, tag) {
  const parts = []
  const fontSize = numPx(style.fontSize) ?? HEADING_SIZE[tag]
  if (fontSize != null) parts.push(`fontSize: ${fontSize}`)
  if (fontWeightBold(style.fontWeight) || tag in HEADING_SIZE) parts.push('fontWeight: FontWeight.bold')
  const fg = flutterColor(style.color)
  if (fg) parts.push(`color: ${fg}`)
  return parts.length ? `TextStyle(${parts.join(', ')})` : null
}

function flutterBoxArgs(style) {
  const args = []
  const padding = numPx(style.padding)
  if (padding != null) args.push(`padding: EdgeInsets.all(${padding})`)
  const margin = numPx(style.margin)
  if (margin != null) args.push(`margin: EdgeInsets.all(${margin})`)
  const width = numPx(style.width)
  if (width != null) args.push(`width: ${width}`)
  const height = numPx(style.height)
  if (height != null) args.push(`height: ${height}`)
  const decoration = []
  const bg = flutterColor(style.backgroundColor || style.background)
  if (bg) decoration.push(`color: ${bg}`)
  const radius = numPx(style.borderRadius)
  if (radius != null) decoration.push(`borderRadius: BorderRadius.circular(${radius})`)
  if (decoration.length) args.push(`decoration: BoxDecoration(${decoration.join(', ')})`)
  return args
}

/** 用 Container 包裹单行表达式（按需）。 */
function flutterLeaf(expr, style, pad) {
  const args = flutterBoxArgs(style)
  if (!args.length) return [`${pad}${expr}`]
  return [
    `${pad}Container(`,
    ...args.map((arg) => `${pad}  ${arg},`),
    `${pad}  child: ${expr},`,
    `${pad})`,
  ]
}

function flutterNode(node, indent) {
  const pad = ' '.repeat(indent)
  const tag = node.tag
  const attrs = isPlainObject(node.attrs) ? node.attrs : {}
  const style = isPlainObject(node.style) ? node.style : {}
  const text = node.text != null ? str(node.text) : ''
  const kids = Array.isArray(node.children) ? node.children : []
  const textStyle = flutterTextStyle(style, tag)

  if (tag === 'button') {
    const expr = `ElevatedButton(onPressed: () {}, child: Text(${dartStr(text)}${textStyle ? `, style: ${textStyle}` : ''}))`
    return flutterLeaf(expr, style, pad)
  }
  if (tag === 'a') {
    const lines = []
    if (attrs.href) lines.push(`${pad}// href: ${cleanComment(attrs.href)}`)
    const label = text || str(attrs.href)
    lines.push(...flutterLeaf(`TextButton(onPressed: () {}, child: Text(${dartStr(label)}${textStyle ? `, style: ${textStyle}` : ''}))`, style, pad))
    return lines
  }
  if (tag === 'input' || tag === 'textarea') {
    const deco = []
    if (attrs['aria-label'] || attrs.placeholder) deco.push(`labelText: ${dartStr(attrs['aria-label'] || attrs.placeholder)}`)
    else if (attrs.id) deco.push(`labelText: ${dartStr(attrs.id)}`)
    if (attrs.placeholder) deco.push(`hintText: ${dartStr(attrs.placeholder)}`)
    deco.push('border: OutlineInputBorder()')
    const expr = `TextField(controller: TextEditingController(text: ${dartStr(attrs.value || text)}), decoration: InputDecoration(${deco.join(', ')}))`
    return flutterLeaf(expr, style, pad)
  }
  if (tag === 'img') {
    const src = str(attrs.src).trim()
    if (!/^https?:\/\//i.test(src)) {
      return [
        `${pad}// 跳过非 http(s) 图片源：${cleanComment(src || '(空)')}`,
        `${pad}const SizedBox.shrink()`,
      ]
    }
    return flutterLeaf(`Image.network(${dartStr(src)}, fit: BoxFit.contain)`, style, pad)
  }
  if (tag === 'hr') {
    return [`${pad}const Divider()`]
  }
  if (FLUTTER_TEXT_TAGS.has(tag)) {
    const expr = `Text(${dartStr(text)}${textStyle ? `, style: ${textStyle}` : ''})`
    return flutterLeaf(expr, style, pad)
  }

  // div / section / ul / ol / 其余容器 → Container + Column
  const args = flutterBoxArgs(style)
  const lines = [`${pad}Container(`]
  for (const arg of args) lines.push(`${pad}  ${arg},`)
  lines.push(`${pad}  child: Column(`)
  lines.push(`${pad}    crossAxisAlignment: CrossAxisAlignment.stretch,`)
  lines.push(`${pad}    children: [`)
  for (const child of kids) {
    for (const line of flutterNode(child, indent + 6)) {
      lines.push(line.endsWith(',') || line.trim().startsWith('//') ? line : `${line},`)
    }
  }
  lines.push(`${pad}    ],`)
  lines.push(`${pad}  ),`)
  lines.push(`${pad})`)
  return lines
}

function renderFlutter(spec) {
  const title = spec.title || 'UI Preview'
  const lines = [
    "import 'package:flutter/material.dart';",
    '',
    'class GeneratedUi extends StatelessWidget {',
    '  const GeneratedUi({super.key});',
    '',
    '  @override',
    '  Widget build(BuildContext context) {',
    '    return MaterialApp(',
    `      title: ${dartStr(title)},`,
    '      home: Scaffold(',
    `        appBar: AppBar(title: Text(${dartStr(title)})),`,
    '        body: SafeArea(',
    '          child: SingleChildScrollView(',
    '            padding: EdgeInsets.all(16),',
    '            child: Column(',
    '              crossAxisAlignment: CrossAxisAlignment.stretch,',
    '              children: [',
  ]
  for (const node of spec.nodes || []) {
    for (const line of flutterNode(node, 16)) {
      lines.push(line.endsWith(',') || line.trim().startsWith('//') ? line : `${line},`)
    }
  }
  lines.push('              ],')
  lines.push('            ),')
  lines.push('          ),')
  lines.push('        ),')
  lines.push('      ),')
  lines.push('    );')
  lines.push('  }')
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

// ---------- Tkinter（Python） ----------

const TK_TEXT_TAGS = new Set([
  'label', 'text', 'h1', 'h2', 'h3', 'h4', 'p', 'span', 'strong', 'em',
  'small', 'li', 'code', 'pre', 'th', 'td', 'legend', 'option', 'hr',
])

function tkFont(style, tag) {
  const size = numPx(style.fontSize) ?? HEADING_SIZE[tag]
  const bold = fontWeightBold(style.fontWeight) || tag in HEADING_SIZE
  if (size == null && !bold) return null
  const parts = ['TkDefaultFont']
  if (size != null) parts.push(Math.round(size))
  if (bold) parts.push('bold')
  return rawPy(`(${parts.map((part) => (typeof part === 'number' ? String(part) : jsonStr(part))).join(', ')})`)
}

function renderTkinter(spec) {
  const title = spec.title || 'UI Preview'
  const viewport = spec.viewport || { width: 1280, height: 800 }
  const bg = (spec.theme && spec.theme.bg) || '#ffffff'
  const lines = [
    'import tkinter as tk',
    'from tkinter import ttk',
    '',
    '',
    'def build_ui(root=None):',
    '    root = root if root is not None else tk.Tk()',
    `    root.title(${jsonStr(title)})`,
    `    root.geometry(${jsonStr(`${Math.round(Number(viewport.width) || 1280)}x${Math.round(Number(viewport.height) || 800)}`)})`,
    `    root.configure(bg=${jsonStr(bg)})`,
  ]
  let seq = 0
  let styleSeq = 0

  const applyTtkStyle = (out, pad, ctor, { bg, fg, font }) => {
    if (!bg && !fg && !font) return
    styleSeq += 1
    const styleName = `Pui${styleSeq}.TWidget`
    const cfg = []
    if (bg) cfg.push(['background', bg])
    if (fg) cfg.push(['foreground', fg])
    if (font) cfg.push(['font', font])
    out.push(`${pad}ttk.Style().configure(${jsonStr(styleName)}, ${pyKwargs(cfg)})`)
    ctor.push(['style', styleName])
  }

  const emitNode = (node, parent, indent) => {
    if (!isPlainObject(node)) return
    seq += 1
    const name = `w${seq}`
    const pad = ' '.repeat(indent)
    const tag = node.tag
    const attrs = isPlainObject(node.attrs) ? node.attrs : {}
    const style = isPlainObject(node.style) ? node.style : {}
    const text = node.text != null ? str(node.text) : ''
    const kids = Array.isArray(node.children) ? node.children : []

    const padding = numPx(style.padding)
    const margin = numPx(style.margin)
    const packArgs = ['side="top"', 'fill="x"']
    if (padding != null || margin != null) {
      packArgs.push(`padx=${padding ?? margin ?? 4}`)
      packArgs.push(`pady=${padding ?? margin ?? 4}`)
    }

    const width = numPx(style.width)
    const height = numPx(style.height)
    const font = tkFont(style, tag)
    const sBg = str(style.backgroundColor || style.background).trim() || null
    const sFg = str(style.color).trim() || null

    const tkLabel = () => {
      const ctor = [['text', tag === 'hr' ? '─'.repeat(40) : text]]
      if (sBg || sFg) {
        if (font) ctor.push(['font', font])
        if (sBg) ctor.push(['bg', sBg])
        if (sFg) ctor.push(['fg', sFg])
        lines.push(`${pad}${name} = tk.Label(${parent}, ${pyKwargs(ctor)})`)
      } else {
        applyTtkStyle(lines, pad, ctor, { bg: null, fg: null, font })
        lines.push(`${pad}${name} = ttk.Label(${parent}, ${pyKwargs(ctor)})`)
      }
      lines.push(`${pad}${name}.pack(${packArgs.join(', ')})`)
    }

    if (tag === 'button' || tag === 'a') {
      if (tag === 'a' && attrs.href) lines.push(`${pad}# href: ${cleanComment(attrs.href)}`)
      const ctor = [
        ['text', text || str(attrs['aria-label']) || str(attrs.href)],
        ['command', rawPy('lambda: None')],
      ]
      if (width != null) ctor.push(['width', Math.max(1, Math.round(width / 8))])
      applyTtkStyle(lines, pad, ctor, { bg: sBg, fg: sFg, font })
      if (attrs.disabled === true) ctor.push(['state', 'disabled'])
      lines.push(`${pad}${name} = ttk.Button(${parent}, ${pyKwargs(ctor)})`)
      lines.push(`${pad}${name}.pack(${packArgs.join(', ')})`)
      return
    }

    if (tag === 'input' || tag === 'textarea') {
      const isText = tag === 'textarea'
      const ctor = []
      if (width != null) ctor.push(['width', Math.max(1, Math.round(width / 8))])
      if (isText) ctor.push(['height', 4])
      applyTtkStyle(lines, pad, ctor, { bg: sBg, fg: sFg, font })
      lines.push(`${pad}${name} = ${isText ? 'tk.Text' : 'ttk.Entry'}(${parent}${ctor.length ? `, ${pyKwargs(ctor)}` : ''})`)
      if (attrs.value || (text && isText)) {
        lines.push(`${pad}${name}.insert(${isText ? "'1.0'" : '0'}, ${jsonStr(attrs.value || text)})`)
      }
      if (attrs.placeholder) lines.push(`${pad}# placeholder: ${cleanComment(attrs.placeholder)}`)
      if (attrs.disabled === true) lines.push(`${pad}${name}.configure(state="disabled")`)
      lines.push(`${pad}${name}.pack(${packArgs.join(', ')})`)
      return
    }

    if (tag === 'img') {
      lines.push(`${pad}# src: ${cleanComment(attrs.src || '(空)')}（Tkinter 不载入图片）`)
      const ctor = [['text', `[图片: ${attrs.alt || ''}]`]]
      if (font) ctor.push(['font', font])
      if (sBg) ctor.push(['bg', sBg])
      if (sFg) ctor.push(['fg', sFg])
      lines.push(`${pad}${name} = tk.Label(${parent}, ${pyKwargs(ctor)})`)
      lines.push(`${pad}${name}.pack(${packArgs.join(', ')})`)
      return
    }

    if (TK_TEXT_TAGS.has(tag)) {
      tkLabel()
      return
    }

    // div / section / ul / ol / 其余容器 → ttk.Frame + pack 子项
    const ctor = []
    if (width != null) ctor.push(['width', Math.round(width)])
    if (height != null) ctor.push(['height', Math.round(height)])
    applyTtkStyle(lines, pad, ctor, { bg: sBg, fg: null, font: null })
    lines.push(`${pad}${name} = ttk.Frame(${parent}${ctor.length ? `, ${pyKwargs(ctor)}` : ''})`)
    lines.push(`${pad}${name}.pack(${packArgs.join(', ')})`)
    for (const child of kids) emitNode(child, name, indent)
  }

  for (const node of spec.nodes || []) emitNode(node, 'root', 4)
  lines.push('    return root')
  lines.push('')
  lines.push('')
  lines.push('if __name__ == "__main__":')
  lines.push('    build_ui().mainloop()')
  lines.push('')
  return lines.join('\n')
}

// ---------- 入口 ----------

function failure(target, errors) {
  return {
    ok: false,
    target,
    language: null,
    code: null,
    document: null,
    stats: null,
    errors,
  }
}

/**
 * 把规格渲染成指定目标的代码（内部先 normalizeSpec，直接喂原始规格也安全）。
 * 返回 `{ ok, target, language, code, document, stats, errors }`，`code === document`。
 */
export function renderTarget(spec, target = 'html') {
  const name = typeof target === 'string' ? target.trim().toLowerCase() : str(target)
  if (!RENDER_TARGETS.includes(name)) {
    return failure(name, [{
      code: 'unknown_target',
      message: `未知渲染目标：${name || '(空)'}；可用 ${RENDER_TARGETS.join(', ')}`,
    }])
  }
  const normalized = normalizeSpec(spec)
  if (!normalized.ok) {
    return failure(name, normalized.errors.map((error) => ({ ...error, source: 'spec' })))
  }
  const clean = normalized.spec
  if (name === 'html') {
    const rendered = renderHtml(clean)
    if (!rendered.ok) return failure(name, rendered.errors.map((error) => ({ ...error, source: 'render' })))
    return {
      ok: true,
      target: 'html',
      language: 'html',
      code: rendered.html,
      document: rendered.html,
      stats: rendered.stats,
      errors: [],
    }
  }
  const stats = specStats(clean.nodes)
  const code = name === 'qml' ? renderQml(clean)
    : name === 'flutter' ? renderFlutter(clean)
      : renderTkinter(clean)
  return {
    ok: true,
    target: name,
    language: LANGUAGES[name],
    code,
    document: code,
    stats,
    errors: [],
  }
}

function dedupeBy(list, keyOf) {
  const seen = new Set()
  const out = []
  for (const item of list || []) {
    const key = keyOf(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function mergeChecks(groups) {
  const map = new Map()
  for (const group of groups) {
    for (const check of group || []) {
      if (!check || !check.name) continue
      const prev = map.get(check.name)
      if (!prev) {
        map.set(check.name, { ...check, sources: [check.source || 'static'] })
        continue
      }
      const level = prev.level === 'error' || check.level === 'error' ? 'error' : (check.level || prev.level)
      map.set(check.name, {
        name: check.name,
        level,
        count: Math.max(prev.count || 0, check.count || 0),
        passed: prev.passed !== false && check.passed !== false,
        sources: [...new Set([...(prev.sources || []), check.source || 'static'])],
      })
    }
  }
  return [...map.values()]
}

/**
 * 框架中立的一条龙验证：normalizeSpec → renderTarget → validateSpec → 可选 HTML DOM。
 * 非 HTML 目标不做 DOM 探针、不截图，但保留完整静态检查。
 */
export async function verifyTarget(spec, options = {}) {
  const target = options && options.target != null ? String(options.target) : 'html'
  const failed = (errors, normalizedSpec = null) => ({
    ok: false,
    target,
    language: null,
    code: null,
    document: null,
    spec: normalizedSpec,
    stats: null,
    errors,
    warnings: [],
    checks: [],
    dom: null,
    screenshot: false,
  })

  const normalized = normalizeSpec(spec)
  if (!normalized.ok) {
    return failed(normalized.errors.map((error) => ({ ...error, source: 'spec' })))
  }
  const rendered = renderTarget(normalized.spec, target)
  if (!rendered.ok) {
    return failed(rendered.errors.map((error) => ({ ...error, source: 'render' })), normalized.spec)
  }

  const stat = validateSpec(normalized.spec)
  const errors = [...stat.errors]
  const warnings = [...stat.warnings]
  const checks = [...stat.checks]
  let dom = null

  if (target === 'html' && typeof options.evaluate === 'function') {
    const domResult = await verifyDom(rendered.code, { evaluate: options.evaluate })
    errors.push(...domResult.errors)
    warnings.push(...domResult.warnings)
    checks.push(...domResult.checks)
    dom = domResult.dom
  } else if (target !== 'html') {
    warnings.push({ ...LIVE_DOM_WARNING, source: 'renderer' })
  }

  const uniqueErrors = dedupeBy(errors, (item) => `${item.check || item.code || ''}|${item.message || ''}`)
  const uniqueWarnings = dedupeBy(warnings, (item) => `${item.check || item.code || ''}|${item.message || ''}`)
  return {
    ok: uniqueErrors.length === 0,
    target,
    language: rendered.language,
    code: rendered.code,
    document: rendered.document,
    spec: normalized.spec,
    stats: rendered.stats,
    errors: uniqueErrors,
    warnings: uniqueWarnings,
    checks: mergeChecks([stat.checks, checks]),
    dom,
    screenshot: false,
  }
}
