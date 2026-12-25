/**
 * UI 工作室（host/ui-studio.js）：结构化 JSON 规格 → HTML → 静态 + DOM 验证。
 *
 * 四步链条各有侧重：
 *   normalizeSpec  安全边界（白名单、协议、注入、规模上限、转义）
 *   renderHtml     确定性文档输出（完整 HTML、内联 style、viewport）
 *   validateSpec   纯静态检查（errors 五类 + warnings 四类 + checks 形状）
 *   verifyDom     静态扫描 + 可选注入 evaluate 做真实 DOM 求值
 *   verifySpec     端到端一条龙，正常/坏规格都能给出 ok 与 errors
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildProbeExpression,
  MAX_DEPTH,
  MAX_NODES,
  normalizeSpec,
  renderHtml,
  validateSpec,
  verifyDom,
  verifySpec,
} from '../host/ui-studio.js'

/** 最小合法规格：一个带标题的容器。 */
function cleanSpec(overrides = {}) {
  return {
    title: 'demo',
    lang: 'zh-CN',
    nodes: [
      { tag: 'h1', text: '标题' },
      { tag: 'p', text: '正文' },
    ],
    ...overrides,
  }
}

const codesOf = (result) => (result.errors || []).map((error) => error.code)
const checksOf = (result) => (result.checks || [])
const byName = (result, name) => checksOf(result).find((check) => check.name === name)

describe('normalizeSpec', () => {
  test('接受合法对象，返回规范化规格', () => {
    const result = normalizeSpec(cleanSpec())
    assert.equal(result.ok, true)
    assert.equal(result.errors, undefined)
    const spec = result.spec
    assert.deepEqual(Object.keys(spec).sort(), ['lang', 'nodes', 'theme', 'title', 'viewport'])
    assert.equal(spec.title, 'demo')
    assert.equal(spec.lang, 'zh-CN')
    assert.deepEqual(spec.theme.primary, '#2563eb')
    assert.deepEqual(spec.viewport, { width: 1280, height: 800 })
    assert.deepEqual(spec.nodes.map((node) => node.tag), ['h1', 'p'])
  })

  test('接受合法 JSON 字符串，并把标签归一化为小写', () => {
    const text = JSON.stringify(cleanSpec())
    const result = normalizeSpec(text)
    assert.equal(result.ok, true)
    assert.equal(result.spec.nodes[0].tag, 'h1')

    const lowered = normalizeSpec(JSON.stringify({ nodes: [{ tag: 'DIV' }] }))
    assert.equal(lowered.ok, true)
    assert.equal(lowered.spec.nodes[0].tag, 'div')
  })

  test('拒绝未知 tag / 非对象根 / 空串 / 坏 JSON', () => {
    assert.equal(normalizeSpec({ nodes: [{ tag: 'script' }] }).ok, false)
    assert.ok(codesOf(normalizeSpec({ nodes: [{ tag: 'script' }] })).includes('tag_not_allowed'))

    assert.ok(codesOf(normalizeSpec([1, 2])).includes('invalid_root'))
    assert.ok(codesOf(normalizeSpec('')).includes('empty_input'))
    assert.ok(codesOf(normalizeSpec('   ')).includes('empty_input'))
    assert.ok(codesOf(normalizeSpec('{not json')).includes('invalid_json'))
    assert.ok(codesOf(normalizeSpec({ title: 'x' })).includes('nodes_required'))
  })

  test('拒绝超限节点数（超过 MAX_NODES 报 too_many_nodes）', () => {
    const nodes = Array.from({ length: MAX_NODES + 1 }, (_, index) => ({ tag: 'p', text: `p${index}` }))
    const result = normalizeSpec({ nodes })
    assert.equal(result.ok, false)
    assert.ok(codesOf(result).includes('too_many_nodes'))

    const within = normalizeSpec({ nodes: Array.from({ length: MAX_NODES }, () => ({ tag: 'p' })) })
    assert.equal(within.ok, true, '正好 MAX_NODES 个节点应当通过')
  })

  test('拒绝超限深度（超过 MAX_DEPTH 报 too_deep）', () => {
    let node = { tag: 'p' }
    for (let level = 0; level <= MAX_DEPTH; level += 1) node = { tag: 'div', children: [node] }
    // 最深节点 depth = MAX_DEPTH + 1，应被拒
    const result = normalizeSpec({ nodes: [node] })
    assert.equal(result.ok, false)
    assert.ok(codesOf(result).includes('too_deep'))

    // 只嵌套到 MAX_DEPTH 层（顶层算第 1 层）则通过
    let ok = { tag: 'p' }
    for (let level = 0; level < MAX_DEPTH - 1; level += 1) ok = { tag: 'div', children: [ok] }
    assert.equal(normalizeSpec({ nodes: [ok] }).ok, true)
  })

  test('拒绝 on* 事件处理属性，且不留在输出里', () => {
    const result = normalizeSpec({
      nodes: [{ tag: 'button', text: '点', attrs: { onclick: 'alert(1)', onFocus: 'x', type: 'button' } }],
    })
    assert.equal(result.ok, false)
    assert.ok(codesOf(result).includes('event_handler_blocked'))
    assert.equal((result.errors || []).length, 2, 'onclick 与 onFocus 各记一条')
    assert.equal(result.spec, undefined)
  })

  test('拒绝 javascript: 等危险协议（href / src）', () => {
    const result = normalizeSpec({
      nodes: [
        { tag: 'a', text: 'x', attrs: { href: 'javascript:alert(1)' } },
        { tag: 'a', text: 'y', attrs: { href: '  data:text/html,<script>1</script>' } },
        { tag: 'a', text: 'z', attrs: { href: 'ftp://example.com/a' } },
        { tag: 'img', attrs: { src: 'javascript:alert(1)', alt: 'a' } },
        { tag: 'img', attrs: { src: 'ftp://example.com/a.png', alt: 'b' } },
      ],
    })
    assert.equal(result.ok, false)
    const codes = codesOf(result)
    assert.ok(codes.includes('unsafe_protocol'), 'javascript:/data: 一律拒绝')
    assert.ok(codes.includes('unsafe_link'), '非白名单链接协议拒绝')
    assert.ok(codes.includes('unsafe_src'), 'img src 只允许 http(s) 或相对路径')
    assert.ok(result.errors.some((error) => error.path.endsWith('.href')))
    assert.ok(result.errors.some((error) => error.path.endsWith('.src')))
  })

  test('清洗 style 里的 url() / expression() / @import 与超长值', () => {
    const result = normalizeSpec({
      nodes: [
        { tag: 'div', style: { background: 'url(https://evil.example/a.png)' } },
        { tag: 'div', style: { width: 'expression(alert(1))' } },
        { tag: 'div', style: { margin: '0 @import evil.css' } },
        { tag: 'div', style: { color: 'x'.repeat(500) } },
      ],
    })
    assert.equal(result.ok, false)
    const codes = codesOf(result)
    assert.equal(codes.filter((code) => code === 'unsafe_style').length, 4, '四类注入与超长样式都记 unsafe_style')
    assert.equal(result.spec, undefined)
  })

  test('文本与属性值被转义，未知属性被丢弃', () => {
    const result = normalizeSpec({
      nodes: [
        {
          tag: 'p',
          text: '<img src=x onerror=alert(1)> & "引号" \'单引号\'',
          attrs: { title: '<b>粗</b> & <i>斜</i>', onmouseover: 'evil()', 'data-x': '1' },
        },
      ],
    })
    // onmouseover 被拒 → 整体不通过；但转义结果仍可直接用 escapeHtml 语义核对
    assert.equal(result.ok, false)
    assert.ok(codesOf(result).includes('event_handler_blocked'))

    const clean = normalizeSpec({
      nodes: [{ tag: 'p', text: '<script>alert(1)</script> & <b>x</b>', attrs: { title: 'a<b>c' } }],
    })
    assert.equal(clean.ok, true)
    assert.equal(clean.spec.nodes[0].text, '&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;x&lt;/b&gt;')
    assert.equal(clean.spec.nodes[0].attrs.title, 'a&lt;b&gt;c')

    const dropped = normalizeSpec({ nodes: [{ tag: 'a', text: 'x', attrs: { href: 'https://a.example', nope: '1' } }] })
    assert.equal(dropped.ok, true)
    assert.deepEqual(Object.keys(dropped.spec.nodes[0].attrs).sort(), ['href'])
  })
})

describe('renderHtml', () => {
  test('输出完整 HTML 文档，含内联 style 与 viewport meta', () => {
    const rendered = renderHtml(normalizeSpec(cleanSpec()).spec)
    assert.equal(rendered.ok, true)
    assert.equal(rendered.document, rendered.html)
    assert.match(rendered.html, /^<!doctype html>/i)
    assert.match(rendered.html, /<html lang="zh-CN">/)
    assert.match(rendered.html, /<meta charset="utf-8">/)
    assert.match(rendered.html, /<meta name="viewport" content="width=device-width, initial-scale=1">/)
    assert.match(rendered.html, /<style>/)
    assert.match(rendered.html, /<\/style>/)
    assert.match(rendered.html, /<title>demo<\/title>/)
    assert.match(rendered.html, /<h1>标题<\/h1>/)
    assert.match(rendered.html, /<p>正文<\/p>/)
    assert.equal(rendered.css.includes('--pui-primary:#2563eb'), true)
    assert.ok(rendered.html.includes(rendered.css), '内联 style 正文要出现在文档里')
  })

  test('恶意文本被转义，不会变成真实标签', () => {
    const rendered = renderHtml(normalizeSpec({
      nodes: [
        { tag: 'h1', text: '<img src=x onerror=alert(1)>' },
        { tag: 'p', text: 'a & b <c> d "e"' },
      ],
    }).spec)
    assert.equal(rendered.ok, true)
    assert.match(rendered.html, /&lt;img src=x onerror=alert\(1\)&gt;/)
    assert.doesNotMatch(rendered.html, /<img src=x/)
    assert.match(rendered.html, /a &amp; b &lt;c&gt; d &quot;e&quot;/)
  })

  test('stats 统计节点数、最大深度与文本字符数', () => {
    const rendered = renderHtml(normalizeSpec({
      nodes: [
        { tag: 'div', children: [{ tag: 'p', text: 'abc' }, { tag: 'span', children: [{ tag: 'small', text: 'de' }] }] },
        { tag: 'h1', text: 'xyz' },
      ],
    }).spec)
    assert.equal(rendered.ok, true)
    assert.deepEqual(rendered.stats, { nodes: 5, maxDepth: 3, textChars: 8 })
  })

  test('渲染阶段再走一遍白名单，坏 spec 不产出文档', () => {
    const result = renderHtml({ title: 'x', nodes: [{ tag: 'script', text: 'bad' }] })
    assert.equal(result.ok, false)
    assert.equal(result.html, null)
    assert.equal(result.document, null)
    assert.equal(result.stats, null)
    assert.ok(codesOf(result).includes('tag_not_allowed'))

    const notSpec = renderHtml(null)
    assert.equal(notSpec.ok, false)
    assert.ok(codesOf(notSpec).includes('invalid_spec'))
  })
})

describe('validateSpec', () => {
  test('五类 error 检查各自命中：duplicate_ids / button_label / input_label / image_alt / link_target', () => {
    const result = validateSpec({
      nodes: [
        { tag: 'p', text: 'a', attrs: { id: 'dup' } },
        { tag: 'p', text: 'b', attrs: { id: 'dup' } },
        { tag: 'button', attrs: { id: 'btn' } },
        { tag: 'input', attrs: { id: 'field', type: 'text' } },
        { tag: 'img', attrs: { src: 'https://example.com/a.png' } },
        { tag: 'a', text: 'link' },
      ],
    })
    assert.equal(result.ok, false)
    for (const check of ['duplicate_ids', 'button_label', 'input_label', 'image_alt', 'link_target']) {
      assert.ok(result.errors.some((error) => error.check === check), `${check} 应记为 error`)
    }
    const found = byName(result, 'duplicate_ids')
    assert.equal(found.level, 'error')
    assert.equal(found.passed, false)
    assert.equal(found.count, 1)
  })

  test('heading_order 与 min_tap_target 给 warning', () => {
    const result = validateSpec({
      nodes: [
        { tag: 'h2', text: '没有 h1' },
        { tag: 'button', text: '点', style: { height: '20px' } },
      ],
    })
    assert.equal(result.ok, true, '只有 warning 时 ok 仍为 true')
    const heading = byName(result, 'heading_order')
    assert.equal(heading.level, 'warning')
    assert.equal(heading.passed, false)
    assert.equal(heading.count, 1)
    assert.ok(result.warnings.some((warning) => warning.check === 'heading_order'))

    const tap = byName(result, 'min_tap_target')
    assert.equal(tap.level, 'warning')
    assert.equal(tap.passed, false)
    assert.ok(result.warnings.some((warning) => warning.check === 'min_tap_target'))

    // 层级跳跃也记 heading_order
    const jump = validateSpec({ nodes: [{ tag: 'h1', text: 'a' }, { tag: 'h4', text: 'b' }] })
    assert.equal(byName(jump, 'heading_order').count, 1)
  })

  test('text_contrast 与 viewport_fit 也能产出 warning', () => {
    const contrast = validateSpec({
      theme: { fg: '#999999', bg: '#aaaaaa' },
      nodes: [{ tag: 'p', text: 'x' }],
    })
    assert.equal(byName(contrast, 'text_contrast').passed, false)
    assert.ok(contrast.warnings.some((warning) => warning.check === 'text_contrast'))

    const fit = validateSpec({
      viewport: { width: 300, height: 400 },
      nodes: [{
        tag: 'div',
        style: { display: 'flex' },
        children: [
          { tag: 'div', style: { width: '200px' } },
          { tag: 'div', style: { width: '200px' } },
        ],
      }],
    })
    assert.equal(byName(fit, 'viewport_fit').passed, false)
    assert.ok(fit.warnings.some((warning) => warning.check === 'viewport_fit'))
  })

  test('干净规格 ok:true，且 checks 形状正确', () => {
    const result = validateSpec(cleanSpec())
    assert.equal(result.ok, true)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.warnings, [])
    assert.deepEqual(checksOf(result).map((check) => check.name), [
      'duplicate_ids', 'button_label', 'input_label', 'image_alt', 'link_target',
      'heading_order', 'text_contrast', 'min_tap_target', 'viewport_fit', 'aesthetic_template', 'web_guidelines',
    ])
    for (const check of checksOf(result)) {
      assert.equal(typeof check.name, 'string')
      assert.equal(typeof check.passed, 'boolean')
      assert.equal(typeof check.level, 'string')
      assert.ok(['error', 'warning'].includes(check.level))
      assert.equal(typeof check.count, 'number')
      assert.equal(check.passed, check.count === 0)
    }
  })

  test('缺 nodes 时返回 spec_shape 错误，不抛异常', () => {
    const result = validateSpec({ title: 'x' })
    assert.equal(result.ok, false)
    assert.equal(result.errors[0].check, 'spec_shape')
    assert.equal(result.errors[0].source, 'static')
    assert.equal(checksOf(result)[0].name, 'spec_shape')
    assert.equal(checksOf(result)[0].passed, false)
  })
})

describe('verifyDom', () => {
  const SAMPLE_HTML = renderHtml(normalizeSpec(cleanSpec()).spec).html

  test('不传 evaluate：dom 为 null，只跑静态扫描', async () => {
    const result = await verifyDom(SAMPLE_HTML)
    assert.equal(result.ok, true)
    assert.equal(result.dom, null)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.warnings, [])
    assert.equal(result.static.elements > 0, true)
    assert.deepEqual(checksOf(result).map((check) => check.name), [
      'duplicate_ids', 'button_label', 'input_label', 'image_alt', 'link_target',
    ])
  })

  test('静态扫描能从 HTML 里找出重复 id / 缺 alt / 缺 href', async () => {
    const html = renderHtml(normalizeSpec({
      nodes: [
        { tag: 'p', text: 'a', attrs: { id: 'dup' } },
        { tag: 'p', text: 'b', attrs: { id: 'dup' } },
        { tag: 'img', attrs: { src: 'https://example.com/a.png' } },
        { tag: 'a', text: 'x' },
      ],
    }).spec).html
    const result = await verifyDom(html)
    assert.equal(result.ok, false)
    const checks = checksOf(result)
    assert.equal(byName(result, 'duplicate_ids').count, 1)
    assert.equal(byName(result, 'image_alt').count, 1)
    assert.equal(byName(result, 'link_target').count, 1)
    assert.ok(result.errors.some((error) => error.source === 'static' && error.path === 'html'))
  })

  test('传 evaluate 桩：只收到字符串表达式，执行求值并合并 DOM 结果，不调用截图', async () => {
    const calls = []
    const evaluate = async (expression) => {
      calls.push(expression)
      return { duplicateIds: [], buttonsWithoutLabel: [], inputsWithoutLabel: [], imagesWithoutAlt: [], overflow: null, smallText: [], lowContrast: [] }
    }
    const result = await verifyDom(SAMPLE_HTML, { evaluate })
    assert.equal(result.ok, true)
    assert.equal(calls.length, 1, '只注入一次探针表达式')
    assert.equal(typeof calls[0], 'string')
    assert.doesNotMatch(calls[0], /screenshot|screenshot|ocr|capture/i, '探针里不含任何截图能力')
    assert.match(calls[0], /document/)
    assert.ok(result.dom, 'dom 应带上 evaluate 的结构化结果')
    assert.equal(result.dom.overflow, null)
    const names = checksOf(result).map((check) => check.name)
    assert.ok(names.includes('horizontal_overflow'))
    assert.ok(names.includes('small_font'))
    assert.ok(names.includes('duplicate_ids'))
  })

  test('evaluate 返回 JSON 字符串也能解析合并', async () => {
    const evaluate = async (expression) => {
      assert.equal(typeof expression, 'string')
      return JSON.stringify({
        duplicateIds: [{ id: 'x', count: 2 }],
        buttonsWithoutLabel: [],
        inputsWithoutLabel: [],
        imagesWithoutAlt: [],
        overflow: { scrollWidth: 800, clientWidth: 600 },
        smallText: [{ tag: 'p', fontSize: '10px' }],
        lowContrast: [],
      })
    }
    const result = await verifyDom(SAMPLE_HTML, { evaluate })
    assert.equal(result.ok, false)
    assert.ok(result.dom.duplicateIds.length === 1)
    assert.equal(byName(result, 'duplicate_ids').count, 1)
    assert.equal(byName(result, 'horizontal_overflow').passed, false)
    assert.equal(byName(result, 'small_font').passed, false)
    assert.ok(result.warnings.some((warning) => warning.check === 'horizontal_overflow' && warning.source === 'dom'))
  })

  test('evaluate 抛错或返回空结果时记 dom_evaluate 错误，dom 仍为 null', async () => {
    const thrown = await verifyDom(SAMPLE_HTML, { evaluate: async () => { throw new Error('boom') } })
    assert.equal(thrown.ok, false)
    assert.equal(thrown.dom, null)
    assert.ok(thrown.errors.some((error) => error.check === 'dom_evaluate'))
    assert.equal(byName(thrown, 'dom_evaluate').level, 'error')

    const empty = await verifyDom(SAMPLE_HTML, { evaluate: async () => null })
    assert.equal(empty.ok, false)
    assert.equal(empty.dom, null)
    assert.ok(empty.errors.some((error) => error.check === 'dom_evaluate'))
  })
})

describe('DOM 探针表达式', () => {
  test('探针表达式返回 JSON 字符串（evaluateExpression 会 String() 结果，返回对象会变成 [object Object]）', () => {
    const expr = buildProbeExpression()
    assert.ok(expr.startsWith('JSON.stringify('), '必须以 JSON.stringify 包裹')
    assert.ok(expr.includes('domProbe') || expr.includes('duplicateIds'), '仍是自包含探针')
    // 真跑一次：在 Node 里执行探针会因没有 document 报错，这里只断言形状与可解析
    assert.doesNotThrow(() => new Function('return ' + expr))
  })
})

describe('审美增强（frontend-design）', () => {
  test('识别三种 AI 模板脸并给 warning，但 ok 仍为 true', () => {
    const cases = [
      { theme: { bg: '#F4F1EA', fg: '#111827', primary: '#c96a4a', font: 'Georgia, serif' }, nodes: [{ tag: 'h1', text: 'T' }] },
      { theme: { bg: '#0b0b0b', fg: '#f5f5f5', primary: '#b4ff39', font: 'sans-serif' }, nodes: [{ tag: 'h1', text: 'T' }] },
      { theme: { bg: '#ffffff', fg: '1px solid', primary: '#111111', font: 'sans-serif' }, nodes: [{ tag: 'div', style: { borderRadius: '0' }, children: [{ tag: 'p', text: 'T' }] }] },
    ]
    for (const spec of cases) {
      const result = validateSpec(spec)
      assert.ok(result.warnings.some((w) => w.check === 'aesthetic_template'), '命中模板脸')
      assert.equal(result.checks.find((c) => c.name === 'aesthetic_template').passed, false)
      assert.equal(result.ok, true, '审美提醒不拦构建')
    }
  })
})

describe('verifySpec', () => {
  test('正常规格端到端 ok:true，各阶段结果都在', async () => {
    const result = await verifySpec(cleanSpec())
    assert.equal(result.ok, true)
    assert.deepEqual(result.errors, [])
    assert.ok(result.spec, '带上规范化规格')
    assert.ok(result.html && result.document)
    assert.ok(result.stats && result.stats.nodes > 0)
    assert.ok(Array.isArray(result.checks) && result.checks.length > 0)
    assert.equal(result.dom, null, '没传 evaluate 时 DOM 为 null')
    assert.match(result.html, /<!doctype html>/i)
  })

  test('坏规格（未知标签）ok:false 且 errors 非空', async () => {
    const result = await verifySpec({ nodes: [{ tag: 'script' }] })
    assert.equal(result.ok, false)
    assert.ok(result.errors.length > 0)
    assert.equal(result.errors[0].source, 'spec')
    assert.equal(result.html, null)
    assert.equal(result.stats, null)
  })

  test('坏规格（危险协议 / 注入样式）ok:false 且 errors 非空', async () => {
    const result = await verifySpec({
      nodes: [
        { tag: 'a', text: 'x', attrs: { href: 'javascript:alert(1)' } },
        { tag: 'div', style: { background: 'url(javascript:1)' } },
      ],
    })
    assert.equal(result.ok, false)
    assert.ok(result.errors.length > 0)
    assert.ok(result.errors.some((error) => error.code === 'unsafe_protocol' || error.check === 'unsafe_protocol'))
    assert.equal(result.html, null)
  })

  test('可通过但 a11y 有缺的规格：ok:false，errors 来自静态检查', async () => {
    const result = await verifySpec({
      nodes: [
        { tag: 'button', attrs: { id: 'btn' } },
        { tag: 'img', attrs: { src: 'https://example.com/a.png' } },
      ],
    })
    assert.equal(result.ok, false)
    assert.ok(result.errors.length > 0)
    assert.ok(result.errors.some((error) => error.check === 'button_label'))
    assert.ok(result.errors.some((error) => error.check === 'image_alt'))
    assert.ok(result.html, '规格本身合法时仍会渲染出文档')
  })

  test('传 evaluate 时端到端合并 DOM 检查，不截图', async () => {
    const expressions = []
    const result = await verifySpec(cleanSpec(), {
      evaluate: async (expression) => {
        expressions.push(expression)
        return JSON.stringify({
          duplicateIds: [], buttonsWithoutLabel: [], inputsWithoutLabel: [], imagesWithoutAlt: [],
          overflow: null, smallText: [], lowContrast: [],
        })
      },
    })
    assert.equal(result.ok, true)
    assert.equal(expressions.length, 1)
    assert.equal(typeof expressions[0], 'string')
    assert.ok(result.dom)
    const names = checksOf(result).map((check) => check.name)
    assert.ok(names.includes('heading_order') && names.includes('horizontal_overflow'))
  })
})
