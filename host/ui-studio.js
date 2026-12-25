/**
 * 大模型 UI 制作与验证最小闭环：结构化 JSON 规格 → 确定性 HTML → DOM/a11y 验证。
 *
 * 分工：
 *   normalizeSpec  安全边界（tag / 属性 / 样式白名单、协议与注入拦截、规模上限）
 *   renderHtml     纯字符串渲染，可重复、无副作用，输出与 spec 一一对应
 *   validateSpec   纯静态检查（不依赖浏览器，可单独跑）
 *   verifyDom      可选：注入 evaluate（对接 host/browser.js 的 CDP 求值）做真实 DOM 检查
 *   verifySpec     串起上面四步
 *
 * 默认不截图：本模块不 import 任何截图 / OCR 能力，视觉兜底留给调用方决定。
 * 零第三方依赖、纯 ESM、离线确定性：同样的 spec 永远渲染出同样的字节。
 */

// ---------- 常量 ----------

export const MAX_NODES = 300
export const MAX_DEPTH = 12
export const MAX_TEXT = 4000
export const MAX_ATTR_VALUE = 2000
export const MAX_STYLE_VALUE = 200
export const MAX_ERRORS = 100
export const MIN_TAP_TARGET = 32
export const MIN_CONTRAST = 4.5
export const MIN_FONT_SIZE = 12

/** 审美增强：AI 生成 UI 最常见的三种模板脸，命中即给 warning（来自 frontend-design skill）。 */
export const GENERIC_DESIGN_PRESETS = Object.freeze([
  { name: 'cream_serif_terracotta', label: '米白底 + 高对比衬线 + 赤陶色（模板脸 1）', bg: /^#f[0-9a-f]?[0-9a-f]?[0-9a-f]?e[a-f0-9a-f]|near-cream/i, accent: /terracotta|#c[0-9a-f]{5}|#b[0-9a-f]{5}/i },
  { name: 'dark_acid_accent', label: '近黑底 + 单一荧光绿/朱红点缀（模板脸 2）', bg: /^#(?:0|1)[0-9a-f]{5}$/i, accent: /#(?:a[c-f]|b[0-9a-f]|c[0-9a-f]|e[0-9a-f]|f[0-9a-f])[0-9a-f]{4}/i },
  { name: 'broadsheet_hairline', label: '报纸式细线 + 零圆角 + 密集分栏（模板脸 3）', border: /^1px solid/i, radius: /^0(?:px)?$/i },
])

export const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 })

export const DEFAULT_THEME = Object.freeze({
  primary: '#2563eb',
  bg: '#ffffff',
  fg: '#111827',
  font: 'system-ui, -apple-system, "Segoe UI", sans-serif',
})

export const TAG_WHITELIST = Object.freeze([
  'div', 'section', 'header', 'footer', 'main', 'nav', 'aside', 'article',
  'h1', 'h2', 'h3', 'h4', 'p', 'span', 'strong', 'em', 'small', 'label',
  'button', 'a', 'input', 'select', 'option', 'textarea', 'ul', 'ol', 'li',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'form', 'fieldset', 'legend',
  'img', 'hr', 'code', 'pre', 'br',
])

export const ATTR_WHITELIST = Object.freeze([
  'id', 'class', 'href', 'src', 'alt', 'type', 'name', 'value', 'placeholder',
  'role', 'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-hidden',
  'for', 'disabled', 'checked', 'required', 'title', 'colspan', 'rowspan',
  'tabindex',
])

export const STYLE_WHITELIST = Object.freeze([
  'display', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'gap',
  'padding', 'margin', 'width', 'height', 'minWidth', 'minHeight', 'maxWidth',
  'color', 'background', 'backgroundColor', 'border', 'borderRadius', 'fontSize',
  'fontWeight', 'lineHeight', 'textAlign', 'gridTemplateColumns', 'overflow',
  'opacity', 'boxShadow', 'position', 'top', 'left', 'right', 'bottom', 'zIndex',
  'cursor', 'whiteSpace',
])

const TAG_SET = new Set(TAG_WHITELIST)
const ATTR_SET = new Set(ATTR_WHITELIST)
const STYLE_SET = new Set(STYLE_WHITELIST)

const VOID_TAGS = new Set(['img', 'hr', 'br', 'input'])
const LABELABLE_TAGS = new Set(['input', 'select', 'textarea'])
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4'])

/** 空元素的样式值直接落成 px 的 CSS 属性。 */
const LENGTH_PROPS = new Set([
  'width', 'height', 'min-width', 'min-height', 'max-width', 'padding',
  'margin', 'font-size', 'border-radius', 'gap', 'top', 'left', 'right',
  'bottom', 'border',
])

/** 样式值里出现这些就判为注入。 */
const UNSAFE_CSS = [
  /expression\s*\(/i,
  /url\s*\(/i,
  /@import/i,
  /[<>]/,
  /[;{}]/,
  /\\/,
]

/** 危险协议（href / src 一律拒绝）。 */
const PROTOCOL_RE = /^\s*(?:javascript|vbscript|livescript|data)\s*:/i
const LINK_SCHEMES = /^(?:https?|mailto|tel)$/i
const IMG_SCHEMES = /^https?$/i

const COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\(\s*[0-9A-Za-z%.,\s/+-]+\)|[A-Za-z]{3,20})$/
const FONT_RE = /^[A-Za-z0-9\s,'"_.-]+$/

const NAMED_COLORS = Object.freeze({
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  silver: [192, 192, 192],
  orange: [255, 165, 0],
  yellow: [255, 255, 0],
  purple: [128, 0, 128],
  teal: [0, 128, 128],
  navy: [0, 0, 128],
  maroon: [128, 0, 0],
  olive: [128, 128, 0],
  lime: [0, 255, 0],
  aqua: [0, 255, 255],
  cyan: [0, 255, 255],
  fuchsia: [255, 0, 255],
  magenta: [255, 0, 255],
})

// ---------- 通用工具 ----------

/**
 * HTML 转义。`&` 只在不是实体引用时转义，所以对已转义的文本再跑一次是幂等的：
 * normalizeSpec 与 renderHtml 都调用它，不会出现 &amp;lt; 这种双重转义。
 */
const ENTITY_GUARD = /&(?!(?:[A-Za-z][A-Za-z0-9]*|#\d+|#[xX][0-9A-Fa-f]+);)/g

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(ENTITY_GUARD, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function pushError(errors, entry) {
  if (errors.length < MAX_ERRORS) errors.push(entry)
}

function camelToKebab(key) {
  return key.replace(/[A-Z]/g, (char) => '-' + char.toLowerCase())
}

function isSafeHref(value) {
  const text = String(value ?? '').trim()
  if (!text) return false
  if (PROTOCOL_RE.test(text)) return false
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text)
  if (!scheme) return true
  return LINK_SCHEMES.test(scheme[1])
}

function isSafeImgSrc(value) {
  const text = String(value ?? '').trim()
  if (!text) return false
  if (PROTOCOL_RE.test(text)) return false
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text)
  if (!scheme) return true
  return IMG_SCHEMES.test(scheme[1])
}

// ---------- 颜色与对比度（WCAG） ----------

/**
 * 解析 CSS 颜色（hex / rgb() / rgba() / 常见命名色）。解析不了返回 null。
 * `transparent` 视为 null：没有颜色就不该报对比度。
 */
export function parseColor(input) {
  const text = String(input ?? '').trim().toLowerCase()
  if (!text || text === 'transparent' || text === 'currentcolor' || text === 'inherit') return null
  if (text.charAt(0) === '#') {
    const hex = text.slice(1)
    const pair = (part) => Number.parseInt(part.length === 1 ? part + part : part, 16)
    if (!/^[0-9a-f]+$/.test(hex)) return null
    if (hex.length === 3 || hex.length === 4) {
      return { r: pair(hex[0]), g: pair(hex[1]), b: pair(hex[2]), a: hex.length === 4 ? pair(hex[3]) / 255 : 1 }
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: pair(hex.slice(0, 2)),
        g: pair(hex.slice(2, 4)),
        b: pair(hex.slice(4, 6)),
        a: hex.length === 8 ? pair(hex.slice(6, 8)) / 255 : 1,
      }
    }
    return null
  }
  const fn = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(text)
  if (!fn) {
    const named = NAMED_COLORS[text]
    return named ? { r: named[0], g: named[1], b: named[2], a: 1 } : null
  }
  if (fn[1].startsWith('hsl')) return null // hsl 不做转换，缺颜色不报
  const parts = fn[2].split(/[,\s/]+/).filter(Boolean)
  if (parts.length < 3) return null
  const channel = (raw) => {
    const num = Number.parseFloat(raw)
    if (!Number.isFinite(num)) return null
    const scaled = raw.includes('%') ? num * 2.55 : num
    return Math.max(0, Math.min(255, Math.round(scaled)))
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

/** WCAG 相对亮度。 */
export function relativeLuminance(color) {
  const channel = (value) => {
    const scaled = value / 255
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b)
}

/** WCAG 对比度（1..21）。 */
export function contrastRatio(a, b) {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}

// ---------- 规格规范化 ----------

function normalizeTheme(value, errors) {
  const theme = { ...DEFAULT_THEME }
  if (value == null) return theme
  if (!isPlainObject(value)) {
    pushError(errors, { path: '$.theme', code: 'invalid_theme', message: 'theme 必须是对象' })
    return theme
  }
  for (const key of ['primary', 'bg', 'fg']) {
    if (value[key] == null) continue
    const text = String(value[key]).trim()
    if (!text || !COLOR_RE.test(text)) {
      pushError(errors, { path: `$.theme.${key}`, code: 'invalid_color', message: `颜色不合法：${text.slice(0, 40) || '(空)'}` })
      continue
    }
    theme[key] = text
  }
  if (value.font != null) {
    const font = String(value.font).trim()
    if (!font || font.length > 120 || !FONT_RE.test(font)) {
      pushError(errors, { path: '$.theme.font', code: 'invalid_font', message: `字体不合法：${font.slice(0, 60) || '(空)'}` })
    } else {
      theme.font = font
    }
  }
  return theme
}

function normalizeViewport(value, errors) {
  const viewport = { ...DEFAULT_VIEWPORT }
  if (value == null) return viewport
  if (!isPlainObject(value)) {
    pushError(errors, { path: '$.viewport', code: 'invalid_viewport', message: 'viewport 必须是对象' })
    return viewport
  }
  for (const key of ['width', 'height']) {
    if (value[key] == null) continue
    const num = Number(value[key])
    if (!Number.isFinite(num) || num <= 0) {
      pushError(errors, { path: `$.viewport.${key}`, code: 'invalid_viewport', message: `viewport.${key} 必须是正数` })
      continue
    }
    viewport[key] = Math.max(200, Math.min(4096, Math.round(num)))
  }
  return viewport
}

function normalizeAttrs(value, errors, path, tag) {
  if (value == null) return undefined
  if (!isPlainObject(value)) {
    pushError(errors, { path, code: 'invalid_attrs', message: 'attrs 必须是对象' })
    return undefined
  }
  const out = {}
  for (const [rawKey, rawValue] of Object.entries(value)) {
    if (rawValue == null) continue
    const key = String(rawKey).trim()
    if (/^on/i.test(key)) {
      pushError(errors, { path: `${path}.${key}`, code: 'event_handler_blocked', message: `拒绝事件处理属性：${key}` })
      continue
    }
    if (!ATTR_SET.has(key) && !/^data-[A-Za-z0-9_.:-]+$/.test(key)) continue
    if (typeof rawValue === 'object') {
      pushError(errors, { path: `${path}.${key}`, code: 'invalid_attr_value', message: `属性值必须是字符串、数字或布尔：${key}` })
      continue
    }
    if (typeof rawValue === 'boolean') {
      out[key] = rawValue
      continue
    }
    const text = String(rawValue)
    if (text.length > MAX_ATTR_VALUE) {
      pushError(errors, { path: `${path}.${key}`, code: 'attr_too_long', message: `属性值超过 ${MAX_ATTR_VALUE} 字符：${key}` })
      continue
    }
    if ((key === 'href' || key === 'src') && PROTOCOL_RE.test(text)) {
      pushError(errors, { path: `${path}.${key}`, code: 'unsafe_protocol', message: `拒绝危险协议：${key}=${text.slice(0, 40)}` })
      continue
    }
    if (key === 'href' && !isSafeHref(text)) {
      pushError(errors, { path: `${path}.${key}`, code: 'unsafe_link', message: `链接协议不在白名单：${text.slice(0, 40)}` })
      continue
    }
    if (key === 'src' && tag === 'img' && !isSafeImgSrc(text)) {
      pushError(errors, { path: `${path}.${key}`, code: 'unsafe_src', message: `img src 只允许 http(s) 或相对路径：${text.slice(0, 40)}` })
      continue
    }
    out[key] = escapeHtml(text)
  }
  return out
}

function normalizeStyle(value, errors, path) {
  if (value == null) return undefined
  if (!isPlainObject(value)) {
    pushError(errors, { path, code: 'invalid_style', message: 'style 必须是对象' })
    return undefined
  }
  const out = {}
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = String(rawKey).trim()
    if (!STYLE_SET.has(key)) continue
    if (rawValue == null) continue
    if (typeof rawValue === 'object') {
      pushError(errors, { path: `${path}.${key}`, code: 'invalid_style_value', message: `样式值必须是字符串或数字：${key}` })
      continue
    }
    const text = String(rawValue).trim()
    if (!text) continue
    if (text.length > MAX_STYLE_VALUE || UNSAFE_CSS.some((re) => re.test(text))) {
      pushError(errors, { path: `${path}.${key}`, code: 'unsafe_style', message: `样式值不安全：${key}=${text.slice(0, 60)}` })
      continue
    }
    out[key] = text
  }
  return Object.keys(out).length ? out : undefined
}

function normalizeNode(node, errors, state, depth, path) {
  if (!isPlainObject(node)) {
    pushError(errors, { path, code: 'node_not_object', message: '节点必须是对象' })
    return null
  }
  if (depth > MAX_DEPTH) {
    pushError(errors, { path, code: 'too_deep', message: `节点深度超过 ${MAX_DEPTH}` })
    return null
  }
  if (state.nodes >= MAX_NODES) {
    if (!state.overflowed) {
      state.overflowed = true
      pushError(errors, { path, code: 'too_many_nodes', message: `节点数超过 ${MAX_NODES}` })
    }
    return null
  }
  state.nodes += 1
  const tag = typeof node.tag === 'string' ? node.tag.trim().toLowerCase() : ''
  if (!TAG_SET.has(tag)) {
    pushError(errors, { path: `${path}.tag`, code: 'tag_not_allowed', message: `标签不在白名单：${tag || '(空)'}` })
    return null
  }
  const out = { tag }
  if (node.text != null) {
    if (typeof node.text !== 'string' && typeof node.text !== 'number') {
      pushError(errors, { path: `${path}.text`, code: 'invalid_text', message: 'text 必须是字符串' })
    } else {
      const value = String(node.text)
      if (value.length > MAX_TEXT) {
        pushError(errors, { path: `${path}.text`, code: 'text_too_long', message: `文本超过 ${MAX_TEXT} 字符` })
      }
      out.text = escapeHtml(value.slice(0, MAX_TEXT))
      state.textChars += out.text.length
    }
  }
  const attrs = normalizeAttrs(node.attrs, errors, `${path}.attrs`, tag)
  if (attrs && Object.keys(attrs).length) out.attrs = attrs
  const style = normalizeStyle(node.style, errors, `${path}.style`)
  if (style) out.style = style
  if (node.children != null) {
    if (!Array.isArray(node.children)) {
      pushError(errors, { path: `${path}.children`, code: 'invalid_children', message: 'children 必须是数组' })
    } else if (node.children.length) {
      const children = []
      node.children.forEach((child, index) => {
        const normalized = normalizeNode(child, errors, state, depth + 1, `${path}.children[${index}]`)
        if (normalized) children.push(normalized)
      })
      if (children.length) out.children = children
    }
  }
  return out
}

/**
 * 校验并规范化规格。输入可以是对象或 JSON 字符串。
 * 成功 `{ ok: true, spec }`，失败 `{ ok: false, errors: [{ path, code, message }] }`。
 */
export function normalizeSpec(input) {
  let raw = input
  if (typeof input === 'string') {
    const text = input.trim()
    if (!text) return { ok: false, errors: [{ path: '$', code: 'empty_input', message: '规格为空' }] }
    try {
      raw = JSON.parse(text)
    } catch (error) {
      return { ok: false, errors: [{ path: '$', code: 'invalid_json', message: `规格不是合法 JSON：${error.message}` }] }
    }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, errors: [{ path: '$', code: 'invalid_root', message: '规格必须是对象或 JSON 对象字符串' }] }
  }
  const errors = []
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 200) : ''
  const lang = typeof raw.lang === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(raw.lang.trim())
    ? raw.lang.trim()
    : 'zh-CN'
  const theme = normalizeTheme(raw.theme, errors)
  const viewport = normalizeViewport(raw.viewport, errors)
  if (!Array.isArray(raw.nodes)) {
    pushError(errors, { path: '$.nodes', code: 'nodes_required', message: '规格必须包含 nodes 数组' })
    return { ok: false, errors }
  }
  const state = { nodes: 0, overflowed: false, textChars: 0 }
  const nodes = []
  raw.nodes.forEach((node, index) => {
    const normalized = normalizeNode(node, errors, state, 1, `$.nodes[${index}]`)
    if (normalized) nodes.push(normalized)
  })
  if (errors.length) return { ok: false, errors }
  return { ok: true, spec: { title, lang, theme, viewport, nodes } }
}

// ---------- 渲染 ----------

function renderTheme(value) {
  const theme = { ...DEFAULT_THEME }
  if (!isPlainObject(value)) return theme
  for (const key of ['primary', 'bg', 'fg']) {
    const text = String(value[key] ?? '').trim()
    if (text && COLOR_RE.test(text)) theme[key] = text
  }
  const font = String(value.font ?? '').trim()
  if (font && font.length <= 120 && FONT_RE.test(font)) theme.font = font
  return theme
}

function renderViewport(value) {
  const viewport = { ...DEFAULT_VIEWPORT }
  if (!isPlainObject(value)) return viewport
  for (const key of ['width', 'height']) {
    const num = Number(value[key])
    if (Number.isFinite(num) && num > 0) viewport[key] = Math.max(200, Math.min(4096, Math.round(num)))
  }
  return viewport
}

function styleToDeclarations(style, errors, path) {
  const decls = []
  for (const [key, rawValue] of Object.entries(style)) {
    if (!STYLE_SET.has(key)) continue
    const text = String(rawValue ?? '').trim()
    if (!text) continue
    if (text.length > MAX_STYLE_VALUE || UNSAFE_CSS.some((re) => re.test(text))) {
      pushError(errors, { path: `${path}.${key}`, code: 'unsafe_style', message: `样式值不安全：${key}=${text.slice(0, 60)}` })
      continue
    }
    const prop = camelToKebab(key)
    const value = /^-?\d+(?:\.\d+)?$/.test(text) && LENGTH_PROPS.has(prop) ? `${text}px` : text
    decls.push(`${prop}:${value}`)
  }
  return decls.join(';')
}

function renderAttrs(attrs) {
  let out = ''
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value == null) continue
    if (value === true) {
      out += ` ${key}`
      continue
    }
    out += ` ${key}="${escapeHtml(value)}"`
  }
  return out
}

function renderNode(node, depth, state, counters, errors, path) {
  if (!isPlainObject(node)) return ''
  const tag = String(node.tag ?? '').toLowerCase()
  if (!TAG_SET.has(tag)) {
    pushError(errors, { path: `${path}.tag`, code: 'tag_not_allowed', message: `标签不在白名单：${tag || '(空)'}` })
    return ''
  }
  if (depth > MAX_DEPTH) {
    pushError(errors, { path, code: 'too_deep', message: `节点深度超过 ${MAX_DEPTH}` })
    return ''
  }
  counters.nodes += 1
  counters.maxDepth = Math.max(counters.maxDepth, depth)
  const indent = '  '.repeat(depth)
  const attrs = isPlainObject(node.attrs) ? { ...node.attrs } : {}
  if (isPlainObject(node.style)) {
    const decls = styleToDeclarations(node.style, errors, `${path}.style`)
    if (decls) {
      const cls = `pui-${state.seq}`
      state.seq += 1
      state.rules.push({ class: cls, decls })
      attrs.class = attrs.class ? `${attrs.class} ${cls}` : cls
    }
  }
  const open = `<${tag}${renderAttrs(attrs)}${VOID_TAGS.has(tag) ? ' />' : '>'}`
  if (VOID_TAGS.has(tag)) return indent + open
  const text = node.text != null ? String(node.text) : ''
  if (text) counters.textChars += text.length
  const kids = Array.isArray(node.children) ? node.children : []
  if (text && !kids.length) return `${indent}${open}${escapeHtml(text)}</${tag}>`
  const inner = []
  if (text) inner.push(`${indent}  ${escapeHtml(text)}`)
  kids.forEach((child, index) => {
    const rendered = renderNode(child, depth + 1, state, counters, errors, `${path}.children[${index}]`)
    if (rendered) inner.push(rendered)
  })
  if (!inner.length) return `${indent}${open}</${tag}>`
  return `${indent}${open}\n${inner.join('\n')}\n${indent}</${tag}>`
}

function buildCss(theme, rules) {
  const lines = [
    '*,*::before,*::after{box-sizing:border-box}',
    `:root{--pui-primary:${theme.primary};--pui-bg:${theme.bg};--pui-fg:${theme.fg}}`,
    `html{background:${theme.bg};color:${theme.fg}}`,
    `body{margin:0;padding:24px;font-family:${theme.font};font-size:14px;line-height:1.5;background:${theme.bg};color:${theme.fg};-webkit-font-smoothing:antialiased}`,
    ':focus-visible{outline:2px solid var(--pui-primary);outline-offset:2px}',
    'h1,h2,h3,h4{margin:0 0 12px;line-height:1.25}',
    'h1{font-size:28px}h2{font-size:22px}h3{font-size:18px}h4{font-size:16px}',
    'p{margin:0 0 12px}',
    'a{color:var(--pui-primary)}',
    'button{border:1px solid var(--pui-primary);background:var(--pui-primary);color:#fff;padding:8px 14px;border-radius:6px;font:inherit;cursor:pointer}',
    'input,select,textarea{font:inherit;padding:8px 10px;border:1px solid #cbd5e1;border-radius:6px;max-width:100%}',
    'img{max-width:100%;height:auto}',
    'table{border-collapse:collapse}',
    'th,td{padding:6px 10px;border:1px solid #e2e8f0;text-align:left}',
    'ul,ol{margin:0 0 12px;padding-left:22px}',
    'code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}',
  ]
  for (const rule of rules) lines.push(`.${rule.class}{${rule.decls}}`)
  return lines.join('\n')
}

function buildDocument({ title, lang, css, body }) {
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(lang || 'zh-CN')}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title || 'UI Preview')}</title>`,
    '<style>',
    css,
    '</style>',
    '</head>',
    '<body>',
    body,
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

/**
 * 把规范化后的规格渲染成一份完整独立 HTML 文档。
 * 返回 `{ ok: true, html, css, document, stats }`；`document` 与 `html` 是同一份完整文档。
 * 渲染阶段会再走一遍白名单与注入拦截（防御纵深），所以直接喂原始 spec 也不会出事。
 */
export function renderHtml(spec) {
  if (!isPlainObject(spec) || !Array.isArray(spec.nodes)) {
    return {
      ok: false,
      errors: [{ path: '$', code: 'invalid_spec', message: 'renderHtml 需要 normalizeSpec 规范化后的规格' }],
      html: null,
      css: '',
      document: null,
      stats: null,
    }
  }
  const errors = []
  const theme = renderTheme(spec.theme)
  const viewport = renderViewport(spec.viewport)
  const counters = { nodes: 0, maxDepth: 0, textChars: 0 }
  const state = { seq: 0, rules: [] }
  const body = spec.nodes
    .map((node, index) => renderNode(node, 1, state, counters, errors, `$.nodes[${index}]`))
    .filter(Boolean)
    .join('\n')
  if (errors.length) {
    return { ok: false, errors, html: null, css: '', document: null, stats: null }
  }
  const css = buildCss(theme, state.rules)
  const html = buildDocument({ title: spec.title, lang: spec.lang, css, body })
  return {
    ok: true,
    html,
    css,
    document: html,
    stats: { nodes: counters.nodes, maxDepth: counters.maxDepth, textChars: counters.textChars },
  }
}

// ---------- 静态验证 ----------

function* walkNodes(nodes, depth = 1, parentPath = '$.nodes', ancestors = []) {
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    if (!isPlainObject(node)) continue
    const entry = { node, depth, path: `${parentPath}[${index}]`, ancestors }
    yield entry
    if (Array.isArray(node.children) && node.children.length) {
      yield* walkNodes(node.children, depth + 1, `${entry.path}.children`, [...ancestors, node])
    }
  }
}

function nodeText(node) {
  const parts = []
  const visit = (current) => {
    if (!isPlainObject(current)) return
    if (current.text != null) parts.push(String(current.text))
    if (Array.isArray(current.children)) current.children.forEach(visit)
  }
  visit(node)
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

function nearestStyleColor(ancestors, props) {
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const style = ancestors[index] && ancestors[index].style
    if (!isPlainObject(style)) continue
    for (const prop of props) {
      const parsed = parseColor(style[prop])
      if (parsed) return parsed
    }
  }
  return null
}

function fixedPx(value) {
  const text = String(value ?? '').trim()
  if (!/^\d+(?:\.\d+)?(?:px)?$/.test(text)) return null
  const num = Number.parseFloat(text)
  return Number.isFinite(num) ? num : null
}

function buildChecks(counts) {
  return counts.map((item) => ({ name: item.name, passed: item.count === 0, level: item.level, count: item.count }))
}

/**
 * 纯静态结构化验证：不需要浏览器，只看规格本身。
 * 返回 `{ ok, errors, warnings, checks }`，checks 每项 `{ name, passed, level, count }`。
 */
export function validateSpec(spec) {
  const errors = []
  const warnings = []
  const pushErr = (check, path, message) => {
    if (errors.length < MAX_ERRORS) errors.push({ check, path, message, source: 'static' })
  }
  const pushWarn = (check, path, message) => {
    if (warnings.length < MAX_ERRORS) warnings.push({ check, path, message, source: 'static' })
  }
  if (!isPlainObject(spec) || !Array.isArray(spec.nodes)) {
    return {
      ok: false,
      errors: [{ check: 'spec_shape', path: '$', message: '规格缺少 nodes 数组', source: 'static' }],
      warnings: [],
      checks: [{ name: 'spec_shape', passed: false, level: 'error', count: 1 }],
    }
  }
  const theme = isPlainObject(spec.theme) ? spec.theme : {}
  const viewport = { ...DEFAULT_VIEWPORT, ...(isPlainObject(spec.viewport) ? spec.viewport : {}) }
  const entries = [...walkNodes(spec.nodes)]

  // duplicate_ids
  const idPaths = new Map()
  for (const { node, path } of entries) {
    const id = isPlainObject(node.attrs) ? node.attrs.id : null
    if (!id) continue
    if (!idPaths.has(id)) idPaths.set(id, [])
    idPaths.get(id).push(path)
  }
  let duplicateIds = 0
  for (const [id, paths] of idPaths) {
    if (paths.length > 1) {
      duplicateIds += 1
      pushErr('duplicate_ids', paths[1], `重复 id：${id}（出现 ${paths.length} 次）`)
    }
  }

  // label[for] 关联表
  const labelFor = new Set()
  for (const { node } of entries) {
    if (node.tag === 'label' && isPlainObject(node.attrs) && node.attrs.for) labelFor.add(String(node.attrs.for))
  }

  // button_label / input_label / image_alt / link_target
  let buttonLabel = 0
  let inputLabel = 0
  let imageAlt = 0
  let linkTarget = 0
  for (const { node, path } of entries) {
    const attrs = isPlainObject(node.attrs) ? node.attrs : {}
    if (node.tag === 'button') {
      const labelled = nodeText(node)
        || String(attrs['aria-label'] ?? '').trim()
        || String(attrs['aria-labelledby'] ?? '').trim()
      if (!labelled) {
        buttonLabel += 1
        pushErr('button_label', path, 'button 缺少可见文本或 aria-label')
      }
    }
    if (LABELABLE_TAGS.has(node.tag)) {
      const type = String(attrs.type ?? '').toLowerCase()
      const isHidden = node.tag === 'input' && type === 'hidden'
      const hasValueLabel = node.tag === 'input'
        && ['submit', 'button', 'reset'].includes(type)
        && String(attrs.value ?? '').trim()
      const named = String(attrs['aria-label'] ?? '').trim()
        || String(attrs['aria-labelledby'] ?? '').trim()
        || (attrs.id && labelFor.has(String(attrs.id)))
      if (!isHidden && !hasValueLabel && !named) {
        inputLabel += 1
        pushErr('input_label', path, `${node.tag} 缺少可访问名称（aria-label 或 label[for]）`)
      }
    }
    if (node.tag === 'img' && !Object.prototype.hasOwnProperty.call(attrs, 'alt')) {
      imageAlt += 1
      pushErr('image_alt', path, 'img 必须有 alt（装饰图用 alt=""）')
    }
    if (node.tag === 'a') {
      const href = attrs.href
      if (!href || /^\s*javascript:/i.test(String(href))) {
        linkTarget += 1
        pushErr('link_target', path, `a 缺少可用 href${href ? `：${String(href)}` : ''}`)
      }
    }
  }

  // heading_order
  let headingOrder = 0
  let prevLevel = 0
  for (const { node, path } of entries) {
    if (!HEADING_TAGS.has(node.tag)) continue
    const level = Number(node.tag.slice(1))
    if (prevLevel === 0 && level > 1) {
      headingOrder += 1
      pushWarn('heading_order', path, `第一个标题是 h${level}，缺 h1`)
    } else if (prevLevel > 0 && level - prevLevel > 1) {
      headingOrder += 1
      pushWarn('heading_order', path, `标题层级跳跃：h${prevLevel} → h${level}`)
    }
    prevLevel = level
  }

  // text_contrast
  let contrast = 0
  const themeFg = parseColor(theme.fg)
  const themeBg = parseColor(theme.bg)
  if (themeFg && themeBg) {
    const ratio = contrastRatio(themeFg, themeBg)
    if (ratio < MIN_CONTRAST) {
      contrast += 1
      pushWarn('text_contrast', '$.theme', `主题前景/背景对比度 ${ratio.toFixed(2)}:1 低于 ${MIN_CONTRAST}:1`)
    }
  }
  for (const { node, path, ancestors } of entries) {
    if (!isPlainObject(node.style)) continue
    const style = node.style
    const ownFg = parseColor(style.color)
    const ownBg = parseColor(style.backgroundColor) || parseColor(style.background)
    if (!ownFg && !ownBg) continue
    const fg = ownFg || nearestStyleColor(ancestors, ['color']) || themeFg
    const bg = ownBg || nearestStyleColor(ancestors, ['backgroundColor', 'background']) || themeBg
    if (!fg || !bg) continue
    const ratio = contrastRatio(fg, bg)
    if (ratio < MIN_CONTRAST) {
      contrast += 1
      pushWarn('text_contrast', path, `对比度 ${ratio.toFixed(2)}:1 低于 ${MIN_CONTRAST}:1`)
    }
  }

  // min_tap_target
  let tapTarget = 0
  for (const { node, path } of entries) {
    if (node.tag !== 'button' && node.tag !== 'a') continue
    if (!isPlainObject(node.style)) continue
    const raw = node.style.height ?? node.style.minHeight
    if (raw == null) continue
    const text = String(raw).trim()
    if (!text || text.includes('%')) continue
    const numeric = text.replace(/px$/i, '')
    if (!/^-?\d+(?:\.\d+)?$/.test(numeric)) continue
    const num = Number.parseFloat(numeric)
    if (Number.isFinite(num) && num < MIN_TAP_TARGET) {
      tapTarget += 1
      pushWarn('min_tap_target', path, `点击目标高度 ${num}px 小于 ${MIN_TAP_TARGET}px`)
    }
  }

  // aesthetic_template：审美增强（frontend-design）——识别三种 AI 模板脸，只报 warning 不判失败。
  // 用户明确要求某个视觉方向时按用户来；这里只把「无意识的默认脸」显式暴露出来。
  let aestheticTemplate = 0
  const themeBgText = String(theme.bg ?? '').trim()
  const themePrimaryText = String(theme.primary ?? '').trim()
  const themeFontText = String(theme.font ?? '').toLowerCase()
  const radiusValues = entries
    .filter(({ node }) => isPlainObject(node.style))
    .map(({ node }) => String(node.style.borderRadius ?? '').trim().toLowerCase())
    .filter(Boolean)
  const hasCreamSerif = /#f[0-9a-f]{5}/i.test(themeBgText)
    && /serif|georgia|times/i.test(themeFontText)
    && /terracotta|#c[0-9a-f]{5}|#b[0-9a-f]{5}/i.test(themePrimaryText)
  const hasDarkAcid = /^#(?:0|1)[0-9a-f]{5}$/i.test(themeBgText)
    && /#(?:a[c-f]|b[0-9a-f]|c[0-9a-f]|e[0-9a-f]|f[0-9a-f])[0-9a-f]{4}/i.test(themePrimaryText)
  const hasBroadsheet = radiusValues.length > 0
    && radiusValues.every((radius) => radius === '0' || radius === '0px')
    && /1px solid/i.test(String(theme.fg ?? ''))
  if (hasCreamSerif || hasDarkAcid || hasBroadsheet) {
    aestheticTemplate += 1
    const label = hasCreamSerif ? GENERIC_DESIGN_PRESETS[0].label
      : hasDarkAcid ? GENERIC_DESIGN_PRESETS[1].label
        : GENERIC_DESIGN_PRESETS[2].label
    pushWarn('aesthetic_template', '$.theme', `命中 AI 模板脸：${label}；若这是刻意选择请忽略，否则按主题重新定色板/字体/签名元素`)
  }

  // web_guidelines：Vercel Web Interface Guidelines 的结构化子集（默认不截图）。
  // 检查 img 尺寸、禁用按钮说明等能从规格直接判定的规则。
  let webGuidelines = 0
  for (const { node, path } of entries) {
    const attrs = isPlainObject(node.attrs) ? node.attrs : {}
    const style = isPlainObject(node.style) ? node.style : {}
    if (node.tag === 'img') {
      if (!attrs.width || !attrs.height) {
        webGuidelines += 1
        pushWarn('web_guidelines', path, 'img 缺少显式 width/height（易引发 CLS）')
      }
    }
    if (node.tag === 'button' && String(style.cursor ?? '') === 'not-allowed') {
      webGuidelines += 1
      pushWarn('web_guidelines', path, '禁用按钮应提供 why / next-step 说明')
    }
  }
  // viewport_fit：只估算「所有子元素都有固定 px 宽度」的横向 flex 行，避免误报
  let viewportFit = 0
  const viewportWidth = Number(viewport.width) || DEFAULT_VIEWPORT.width
  for (const { node, path } of entries) {
    if (!isPlainObject(node.style)) continue
    if (String(node.style.display ?? '') !== 'flex') continue
    if (String(node.style.flexDirection ?? '') === 'column') continue
    const kids = Array.isArray(node.children) ? node.children : []
    if (kids.length < 2) continue
    const widths = kids.map((kid) => (isPlainObject(kid.style) ? fixedPx(kid.style.width) : null))
    if (widths.some((width) => width == null)) continue
    const gapText = String(node.style.gap ?? '0').replace(/px$/i, '')
    const gap = Number.parseFloat(gapText)
    const total = widths.reduce((sum, width) => sum + width, 0) + (Number.isFinite(gap) ? gap : 0) * (kids.length - 1)
    if (total > viewportWidth) {
      viewportFit += 1
      pushWarn('viewport_fit', path, `固定横向总宽 ${Math.round(total)}px 超过视口 ${viewportWidth}px`)
    }
  }

  const checks = buildChecks([
    { name: 'duplicate_ids', count: duplicateIds, level: 'error' },
    { name: 'button_label', count: buttonLabel, level: 'error' },
    { name: 'input_label', count: inputLabel, level: 'error' },
    { name: 'image_alt', count: imageAlt, level: 'error' },
    { name: 'link_target', count: linkTarget, level: 'error' },
    { name: 'heading_order', count: headingOrder, level: 'warning' },
    { name: 'text_contrast', count: contrast, level: 'warning' },
    { name: 'min_tap_target', count: tapTarget, level: 'warning' },
    { name: 'viewport_fit', count: viewportFit, level: 'warning' },
    { name: 'aesthetic_template', count: aestheticTemplate, level: 'warning' },
    { name: 'web_guidelines', count: webGuidelines, level: 'warning' },
  ])

  return { ok: errors.length === 0, errors, warnings, checks }
}

// ---------- 页面内探针（会被 toString() 注入到浏览器执行） ----------

/**
 * 在真实页面里跑一次的 DOM/a11y 探针。
 * 必须自包含：不引用模块作用域里的任何东西。
 */
function domProbe() {
  const LIMIT = 20
  const out = {
    url: typeof location === 'undefined' ? '' : String(location.href),
    title: document.title,
    lang: document.documentElement.getAttribute('lang') || '',
    total: 0,
    duplicateIds: [],
    buttonsWithoutLabel: [],
    inputsWithoutLabel: [],
    imagesWithoutAlt: [],
    overflow: null,
    focusable: 0,
    smallText: [],
    lowContrast: [],
    viewport: {
      width: document.documentElement.clientWidth,
      height: document.documentElement.clientHeight,
    },
  }

  const colorOf = (input) => {
    const text = String(input || '').trim().toLowerCase()
    if (!text || text === 'transparent' || text === 'currentcolor' || text === 'inherit') return null
    if (text.charAt(0) === '#') {
      const hex = text.slice(1)
      const pair = (part) => parseInt(part.length === 1 ? part + part : part, 16)
      if (hex.length === 3 || hex.length === 4) return { r: pair(hex[0]), g: pair(hex[1]), b: pair(hex[2]), a: hex.length === 4 ? pair(hex[3]) / 255 : 1 }
      if (hex.length === 6 || hex.length === 8) return { r: pair(hex.slice(0, 2)), g: pair(hex.slice(2, 4)), b: pair(hex.slice(4, 6)), a: hex.length === 8 ? pair(hex.slice(6, 8)) / 255 : 1 }
      return null
    }
    const fn = /^rgba?\(([^)]*)\)$/.exec(text)
    if (!fn) return null
    const parts = fn[1].split(/[,\s/]+/).filter(Boolean)
    if (parts.length < 3) return null
    const channel = (raw) => {
      const num = parseFloat(raw)
      if (!isFinite(num)) return null
      return Math.max(0, Math.min(255, raw.indexOf('%') >= 0 ? Math.round(num * 2.55) : Math.round(num)))
    }
    const r = channel(parts[0])
    const g = channel(parts[1])
    const b = channel(parts[2])
    if (r === null || g === null || b === null) return null
    let a = 1
    if (parts[3] != null) {
      const num = parseFloat(parts[3])
      if (isFinite(num)) a = parts[3].indexOf('%') >= 0 ? num / 100 : num
    }
    return { r: r, g: g, b: b, a: a }
  }

  const luminance = (c) => {
    const ch = (v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b)
  }

  const ratioOf = (a, b) => {
    const la = luminance(a)
    const lb = luminance(b)
    const hi = Math.max(la, lb)
    const lo = Math.min(la, lb)
    return (hi + 0.05) / (lo + 0.05)
  }

  const solidBackground = (el) => {
    let node = el
    for (let i = 0; i < 8 && node; i += 1) {
      const parsed = colorOf(getComputedStyle(node).backgroundColor)
      if (parsed && parsed.a >= 0.9) return parsed
      node = node.parentElement
    }
    return null
  }

  const elements = Array.prototype.slice.call(document.querySelectorAll('body *'))
  out.total = elements.length

  const labelFor = new Set()
  Array.prototype.forEach.call(document.querySelectorAll('label[for]'), (label) => labelFor.add(label.getAttribute('for')))

  const hasName = (el) => {
    if (String(el.getAttribute('aria-label') || '').trim()) return true
    if (String(el.getAttribute('aria-labelledby') || '').trim()) return true
    const id = el.getAttribute('id')
    if (id && labelFor.has(id)) return true
    if (el.closest && el.closest('label')) return true
    return false
  }

  const ids = new Map()
  elements.forEach((el) => {
    const id = el.getAttribute('id')
    if (id) ids.set(id, (ids.get(id) || 0) + 1)
  })
  ids.forEach((count, id) => {
    if (count > 1 && out.duplicateIds.length < LIMIT) out.duplicateIds.push({ id: id, count: count })
  })

  elements.forEach((el) => {
    const tag = el.tagName.toLowerCase()
    if (tag === 'button') {
      if (!hasName(el) && !String(el.textContent || '').trim() && out.buttonsWithoutLabel.length < LIMIT) {
        out.buttonsWithoutLabel.push({ tag: tag, id: el.getAttribute('id') || '' })
      }
      return
    }
    if (tag === 'img') {
      if (!el.hasAttribute('alt') && out.imagesWithoutAlt.length < LIMIT) {
        out.imagesWithoutAlt.push({ src: el.getAttribute('src') || '' })
      }
      return
    }
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = String(el.getAttribute('type') || '').toLowerCase()
      const skip = tag === 'input' && (
        type === 'hidden'
        || (['submit', 'button', 'reset'].indexOf(type) >= 0 && String(el.getAttribute('value') || '').trim())
      )
      if (!skip && !hasName(el) && out.inputsWithoutLabel.length < LIMIT) {
        out.inputsWithoutLabel.push({ tag: tag, type: type, id: el.getAttribute('id') || '' })
      }
    }
  })

  const root = document.documentElement
  if (root.scrollWidth > root.clientWidth + 2) {
    out.overflow = { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth }
  } else if (document.body && document.body.scrollWidth > root.clientWidth + 2) {
    out.overflow = { scrollWidth: document.body.scrollWidth, clientWidth: root.clientWidth }
  }

  const focusables = document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [tabindex]')
  out.focusable = Array.prototype.filter.call(focusables, (el) => !el.disabled && el.tabIndex >= 0).length

  elements.forEach((el) => {
    const hasOwnText = Array.prototype.some.call(el.childNodes, (node) => node.nodeType === 3 && String(node.nodeValue || '').trim())
    if (!hasOwnText) return
    const style = getComputedStyle(el)
    const size = parseFloat(style.fontSize)
    if (isFinite(size) && size < 12 && out.smallText.length < LIMIT) {
      out.smallText.push({ tag: el.tagName.toLowerCase(), fontSize: Math.round(size * 10) / 10 })
    }
    const fg = colorOf(style.color)
    const bg = solidBackground(el)
    if (fg && bg) {
      const ratio = ratioOf(fg, bg)
      if (ratio < 4.5 && out.lowContrast.length < LIMIT) {
        out.lowContrast.push({
          tag: el.tagName.toLowerCase(),
          ratio: Math.round(ratio * 100) / 100,
          text: String(el.textContent || '').trim().slice(0, 40),
        })
      }
    }
  })

  return out
}

/**
 * 生成注入给 evaluate 的表达式（自包含 IIFE）。
 *
 * 末尾必须 JSON.stringify：host/browser.js 的 evaluateExpression 对结果做 String()
 * 取回，直接返回对象会变成 "[object Object]"，DOM 检查会静默失效（实测过）。
 */
export function buildProbeExpression() {
  return `JSON.stringify((${domProbe.toString()})())`
}

// ---------- HTML 静态扫描（verifyDom 的 static 部分） ----------

function parseAttrString(source) {
  const attrs = {}
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*"([^"]*)")?/g
  let match
  while ((match = re.exec(source))) {
    const key = match[1].toLowerCase()
    if (Object.prototype.hasOwnProperty.call(attrs, key)) continue
    attrs[key] = match[2] == null ? '' : match[2]
  }
  return attrs
}

function scanTags(html, visit) {
  const re = /<([A-Za-z][A-Za-z0-9-]*)((?:\s[^<>]*?)?)\/?>/g
  let match
  while ((match = re.exec(html))) visit(match[1].toLowerCase(), parseAttrString(match[2] || ''))
}

function stripTags(text) {
  return String(text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
}

/** 对渲染出的 HTML 做正则级静态扫描（不需要浏览器）。 */
export function scanHtml(html) {
  const source = String(html ?? '')
  const scannable = source.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '')
  const stats = { elements: 0, duplicateIds: [], buttonsWithoutLabel: [], inputsWithoutLabel: [], imagesWithoutAlt: [], linksWithoutTarget: [] }
  const ids = new Map()
  scanTags(scannable, (tag, attrs) => {
    stats.elements += 1
    if (!attrs.id) return
    if (!ids.has(attrs.id)) ids.set(attrs.id, 0)
    ids.set(attrs.id, ids.get(attrs.id) + 1)
  })
  ids.forEach((count, id) => {
    if (count > 1) stats.duplicateIds.push({ id, count })
  })

  const labelFor = new Set()
  scanTags(scannable, (tag, attrs) => {
    if (tag === 'label' && attrs.for) labelFor.add(attrs.for)
  })

  scanTags(scannable, (tag, attrs) => {
    if (tag === 'img' && !Object.prototype.hasOwnProperty.call(attrs, 'alt')) {
      stats.imagesWithoutAlt.push({ src: attrs.src || '' })
    }
    if (tag === 'a') {
      if (!attrs.href || /^\s*javascript:/i.test(attrs.href)) {
        stats.linksWithoutTarget.push({ href: attrs.href || '' })
      }
    }
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = String(attrs.type || '').toLowerCase()
      const skip = tag === 'input' && (
        type === 'hidden'
        || (['submit', 'button', 'reset'].includes(type) && String(attrs.value || '').trim())
      )
      const named = String(attrs['aria-label'] || '').trim()
        || String(attrs['aria-labelledby'] || '').trim()
        || (attrs.id && labelFor.has(attrs.id))
      if (!skip && !named) stats.inputsWithoutLabel.push({ tag, type, id: attrs.id || '' })
    }
  })

  const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi
  let button
  while ((button = buttonRe.exec(scannable))) {
    const attrs = parseAttrString(button[1])
    const labelled = stripTags(button[2]) || String(attrs['aria-label'] || '').trim() || String(attrs['aria-labelledby'] || '').trim()
    if (!labelled) stats.buttonsWithoutLabel.push({ id: attrs.id || '' })
  }
  return stats
}

function checksFromHtmlStats(stats) {
  const counts = [
    { name: 'duplicate_ids', count: stats.duplicateIds.length, level: 'error' },
    { name: 'button_label', count: stats.buttonsWithoutLabel.length, level: 'error' },
    { name: 'input_label', count: stats.inputsWithoutLabel.length, level: 'error' },
    { name: 'image_alt', count: stats.imagesWithoutAlt.length, level: 'error' },
    { name: 'link_target', count: stats.linksWithoutTarget.length, level: 'error' },
  ]
  return buildChecks(counts)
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
      const level = prev.level === 'error' || check.level === 'error' ? 'error' : 'warning'
      map.set(check.name, {
        name: check.name,
        level,
        count: Math.max(prev.count, check.count),
        passed: prev.count === 0 && check.count === 0,
        sources: [...new Set([...(prev.sources || []), check.source || 'static'])],
      })
    }
  }
  return [...map.values()].map((check) => ({ ...check, passed: check.count === 0 }))
}

// ---------- DOM 验证 ----------

function coerceDomResult(raw) {
  if (raw == null) return null
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (typeof raw === 'object') return raw
  return null
}

function domErrorsAndWarnings(dom) {
  const errors = []
  const warnings = []
  const push = (list, check, message) => {
    if (list.length < MAX_ERRORS) list.push({ check, path: 'dom', message, source: 'dom' })
  }
  for (const item of dom.duplicateIds || []) push(errors, 'duplicate_ids', `页面里重复 id：${item.id}（${item.count} 次）`)
  for (const item of dom.buttonsWithoutLabel || []) push(errors, 'button_label', `button 没有可见标签：${item.id || '(无 id)'}`)
  for (const item of dom.inputsWithoutLabel || []) push(errors, 'input_label', `${item.tag} 没有可访问名称：${item.id || '(无 id)'}`)
  for (const item of dom.imagesWithoutAlt || []) push(errors, 'image_alt', `img 缺少 alt：${item.src || '(无 src)'}`)
  if (dom.overflow) push(warnings, 'horizontal_overflow', `横向溢出：scrollWidth ${dom.overflow.scrollWidth} > clientWidth ${dom.overflow.clientWidth}`)
  for (const item of dom.smallText || []) push(warnings, 'small_font', `${item.tag} 字号 ${item.fontSize}px 小于 ${MIN_FONT_SIZE}px`)
  for (const item of dom.lowContrast || []) push(warnings, 'text_contrast', `${item.tag} 对比度 ${item.ratio}:1 低于 ${MIN_CONTRAST}:1（${item.text}）`)
  return { errors, warnings }
}

function checksFromDom(dom) {
  const counts = [
    { name: 'duplicate_ids', count: (dom.duplicateIds || []).length, level: 'error' },
    { name: 'button_label', count: (dom.buttonsWithoutLabel || []).length, level: 'error' },
    { name: 'input_label', count: (dom.inputsWithoutLabel || []).length, level: 'error' },
    { name: 'image_alt', count: (dom.imagesWithoutAlt || []).length, level: 'error' },
    { name: 'horizontal_overflow', count: dom.overflow ? 1 : 0, level: 'warning' },
    { name: 'small_font', count: (dom.smallText || []).length, level: 'warning' },
    { name: 'text_contrast', count: (dom.lowContrast || []).length, level: 'warning' },
  ]
  return buildChecks(counts)
}

/**
 * 可选的浏览器 DOM/a11y 验证。
 *
 * `options.evaluate` 是注入的求值函数，签名 `async (expression) => any`，与 host/browser.js
 * 的 CDP 求值对接（returnByValue 直接回对象或 JSON 字符串都行）。不传就只跑静态扫描，
 * 返回 `{ ok: true, static, dom: null }`。
 *
 * 只做 DOM 与 a11y 查询，不截图、不调用任何 screenshot / OCR。
 */
export async function verifyDom(html, options = {}) {
  const source = typeof html === 'string' ? html : String(html ?? '')
  const stats = scanHtml(source)
  const staticChecks = checksFromHtmlStats(stats)
  const staticErrors = []
  const staticWarnings = []
  const pushStatic = (list, check, message) => {
    if (list.length < MAX_ERRORS) list.push({ check, path: 'html', message, source: 'static' })
  }
  for (const item of stats.duplicateIds) pushStatic(staticErrors, 'duplicate_ids', `页面里重复 id：${item.id}（${item.count} 次）`)
  for (const item of stats.buttonsWithoutLabel) pushStatic(staticErrors, 'button_label', `button 没有可见标签：${item.id || '(无 id)'}`)
  for (const item of stats.inputsWithoutLabel) pushStatic(staticErrors, 'input_label', `${item.tag} 没有可访问名称：${item.id || '(无 id)'}`)
  for (const item of stats.imagesWithoutAlt) pushStatic(staticErrors, 'image_alt', `img 缺少 alt：${item.src || '(无 src)'}`)
  for (const item of stats.linksWithoutTarget) pushStatic(staticErrors, 'link_target', `a 缺少可用 href：${item.href || '(空)'}`)

  const evaluate = typeof options.evaluate === 'function' ? options.evaluate : null
  if (!evaluate) {
    return { ok: staticErrors.length === 0, errors: staticErrors, warnings: staticWarnings, static: stats, dom: null, checks: staticChecks }
  }

  let dom = null
  let domError = null
  try {
    dom = coerceDomResult(await evaluate(buildProbeExpression()))
    if (!dom) domError = 'evaluate 没有返回结构化结果（需要对象或 JSON 字符串）'
  } catch (error) {
    domError = `evaluate 执行失败：${error && error.message ? error.message : String(error)}`
  }

  if (!dom) {
    const errors = [...staticErrors, { check: 'dom_evaluate', path: 'dom', message: domError, source: 'dom' }]
    return {
      ok: false,
      errors,
      warnings: staticWarnings,
      static: stats,
      dom: null,
      checks: mergeChecks([staticChecks, buildChecks([{ name: 'dom_evaluate', count: 1, level: 'error' }])]),
    }
  }

  const domResult = domErrorsAndWarnings(dom)
  const errors = [...staticErrors]
  for (const error of domResult.errors) {
    if (errors.some((existing) => existing.check === error.check && existing.message === error.message)) continue
    errors.push(error)
  }
  const warnings = [...staticWarnings]
  for (const warning of domResult.warnings) {
    if (warnings.some((existing) => existing.check === warning.check && existing.message === warning.message)) continue
    warnings.push(warning)
  }
  return {
    ok: domResult.errors.length === 0 && staticErrors.length === 0,
    errors,
    warnings,
    static: stats,
    dom,
    checks: mergeChecks([staticChecks, checksFromDom(dom)]),
  }
}

// ---------- 一条龙 ----------

/**
 * 串联 normalizeSpec → renderHtml → validateSpec → verifyDom。
 * 任一步失败都能拿到具体 errors，不会抛异常。
 */
export async function verifySpec(input, options = {}) {
  const normalized = normalizeSpec(input)
  if (!normalized.ok) {
    return { ok: false, spec: null, html: null, document: null, stats: null, errors: normalized.errors.map((error) => ({ ...error, source: 'spec' })), warnings: [], checks: [], dom: null }
  }
  const rendered = renderHtml(normalized.spec)
  if (!rendered.ok) {
    return { ok: false, spec: normalized.spec, html: null, document: null, stats: null, errors: rendered.errors.map((error) => ({ ...error, source: 'render' })), warnings: [], checks: [], dom: null }
  }
  const stat = validateSpec(normalized.spec)
  const domResult = await verifyDom(rendered.html, options)

  const errors = [...stat.errors]
  for (const error of domResult.errors) {
    if (errors.some((existing) => existing.check === error.check)) continue
    errors.push(error)
  }
  const warnings = [...stat.warnings]
  for (const warning of domResult.warnings) {
    if (warnings.some((existing) => existing.check === warning.check && existing.message === warning.message)) continue
    warnings.push(warning)
  }
  const checks = mergeChecks([stat.checks, domResult.checks])

  return {
    ok: errors.length === 0,
    spec: normalized.spec,
    html: rendered.html,
    document: rendered.document,
    stats: rendered.stats,
    errors,
    warnings,
    checks,
    dom: domResult.dom,
  }
}
