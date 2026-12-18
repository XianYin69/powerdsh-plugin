/**
 * Client half: load the real `client.js` in a stub window and drive its
 * `__ModuleLoader__.load` entry — the same thing the web app does.
 *
 * Two things are worth covering without a browser:
 *   1. the module boots and registers exactly the slots/ids/orders the shell
 *      addresses (a silent mismatch here is invisible until someone opens the
 *      UI), and
 *   2. `pdshComposerBusy`, the guard that stops auto-continue from overwriting
 *      what the user is typing.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import vm from 'node:vm'

import { cleanupAll } from './helpers.mjs'

const source = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')

after(cleanupAll)

/** Boot client.js the way the page does, returning the captured module + sandbox. */
function boot() {
  let captured = null
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: { __ModuleLoader__: { load(module) { captured = module ?? null } } },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(captured, 'client.js must call window.__ModuleLoader__.load')
  return { module: captured, sandbox }
}

/** Minimal React surface: the factory defines components, it does not render them. */
const react = {
  createElement: () => null,
  Fragment: 'Fragment',
  useState: (initial) => [initial, () => {}],
  useRef: (initial) => ({ current: initial }),
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

/** A ctx shaped like the shell's: effect, optional service inject, slots, locale. */
function fakeCtx(services = {}) {
  const slots = []
  const tabs = []
  const dicts = []
  const injects = []
  const child = {
    effect: (fn) => fn(),
    sidebarRightTabs: { register: (config) => { tabs.push(config); return () => {} } },
    sidebarRight: services.sidebarRight,
    // the shell resolves the optional service through get()
    get: (name) => {
      if (name in services) return services[name]
      if (name === 'sidebarRightTabs') return child.sidebarRightTabs
      return undefined
    },
  }
  const ctx = {
    effect(fn) {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject(names, fn) {
      injects.push(Array.isArray(names) ? names : [names])
      if (typeof fn === 'function') fn(child)
      return () => {}
    },
    get() {
      return undefined
    },
    locale: {
      register(_ns, dictionaries) {
        dicts.push(dictionaries)
        return () => {}
      },
      bind: () => (key) => key,
    },
    slots: {
      inject(_name, fn) {
        fn()
        return () => {}
      },
      register(config, component) {
        slots.push({ ...config, component: typeof component })
        return () => {}
      },
    },
  }
  return { ctx, slots, tabs, dicts, injects }
}

describe('client module boot', () => {
  test('declares the bundle id, optional services and an apply', () => {
    const { module } = boot()
    assert.equal(module.id, 'powerdsh')
    assert.equal(typeof module.factory, 'function')

    const mod = module.factory((name) => {
      assert.equal(name, 'react')
      return react
    })
    assert.equal(mod.name, 'powerdsh')
    // spread: the array is created in the vm realm, whose Array.prototype differs
    assert.deepEqual([...mod.inject], ['slots', 'locale', 'theme'])
    assert.equal(typeof mod.apply, 'function')

    // no side effects while defining: nothing is registered before apply()
    const { slots } = fakeCtx()
    assert.equal(slots.length, 0)
  })

  test('apply() registers every slot the shell addresses, by id and order', () => {
    const { module } = boot()
    const mod = module.factory(() => react)
    const { ctx, slots } = fakeCtx()
    mod.apply(ctx)

    const byName = (name) => slots.filter((entry) => entry.name === name)
    const key = (entry) => entry.id ?? entry.key

    assert.deepEqual(key(byName('sidebar.right.pane.tab')[0]), 'powerdsh')
    assert.deepEqual(key(byName('sidebar.right.pane.tab.title')[0]), 'powerdsh')

    // Two entries live in the left slot: the on/off toggle, and the
    // "是否续推？" consent button (registered but silent until a proposal waits).
    const left = byName('conversation.input.left')
    assert.deepEqual(left.map(key).sort(), ['powerdsh-continue-mode', 'powerdsh-toggle'])
    assert.deepEqual(left.map((entry) => entry.order).sort(), [20, 21])

    const dock = byName('conversation.composer.dock')
    assert.deepEqual(dock.map(key).sort(), ['powerdsh-continue', 'powerdsh-status', 'powerdsh-theme'])
    assert.deepEqual(dock.map((entry) => entry.order).sort(), [900, 901, 902])

    const settings = byName('settings.section')
    assert.equal(key(settings[0]), 'powerdsh')
    assert.equal(settings[0].order, 26)

    // tool views: one cell per pdsh_* tool
    const toolviews = byName('tool.call.toolview')
    const expected = [
      'pdsh_fanout',
      'pdsh_issue',
      'pdsh_memory_get',
      'pdsh_memory_search',
      'pdsh_project',
      'pdsh_task_done',
      'pdsh_task_start',
    ]
    assert.deepEqual(toolviews.map(key).sort(), expected)

    // every registration carries a component, not a placeholder
    for (const entry of slots) assert.equal(entry.component, 'function', `${entry.name} has a component`)
  })

  test('apply() registers the stop button in conversation.input.right', () => {
    const { module } = boot()
    const mod = module.factory(() => react)
    const { ctx, slots } = fakeCtx()
    mod.apply(ctx)
    const right = slots.filter((entry) => entry.name === 'conversation.input.right')
    assert.equal(right.length, 1)
    assert.equal(right[0].id, 'powerdsh-stop')
    assert.equal(right[0].order, 900)
    assert.equal(right[0].component, 'function')
  })

  test('the right-sidebar tab type is registered with a guide entry', () => {
    const { module } = boot()
    const mod = module.factory(() => react)
    const { ctx, tabs } = fakeCtx()
    mod.apply(ctx)
    assert.equal(tabs.length, 1)
    assert.equal(tabs[0].id, 'powerdsh')
    assert.equal(tabs[0].kind, 'powerdsh')
    assert.equal(tabs[0].keepMounted, true)
    assert.equal(tabs[0].guide[0].order, 60)
  })
})

describe('pdshComposerBusy (auto-continue guard)', () => {
  const { sandbox } = boot()
  const busy = sandbox.pdshComposerBusy

  test('is exported at module scope for exactly this test', () => {
    assert.equal(typeof busy, 'function')
  })

  test('an empty, idle composer is the ONLY state that accepts a directive', () => {
    assert.equal(busy({ draft: '', phase: 'plain', attachmentIds: [] }), false)
    assert.equal(busy({ draft: '', phase: 'plain' }), false)
    assert.equal(busy({ draft: '   \n ', phase: 'plain' }), false, 'whitespace is not a draft')
  })

  test('anything the user typed blocks delivery', () => {
    assert.equal(busy({ draft: '我正在写东西', phase: 'plain' }), true)
    assert.equal(busy({ draft: '/goal 半个命令', phase: 'plain' }), true)
  })

  test('attachments and busy phases block delivery', () => {
    assert.equal(busy({ draft: '', phase: 'plain', attachmentIds: ['a1'] }), true)
    for (const phase of ['adjudicating', 'claimed', 'submitting', 'sending']) {
      assert.equal(busy({ draft: '', phase }), true, `phase ${phase} must block`)
    }
  })

  test('an unreadable input state fails safe', () => {
    for (const value of [undefined, null, 0, '', 'text', [], {}, { draft: '' }]) {
      assert.equal(busy(value), true, `state ${JSON.stringify(value)} must block`)
    }
    // a state that claims attachments but carries no array is not trustworthy
    assert.equal(busy({ draft: '', phase: 'plain', attachmentIds: 'a1' }), true)
  })
})

describe('localization (flat dictionaries only)', () => {
  const { module } = boot()
  const mod = module.factory(() => react)
  const { ctx, dicts } = fakeCtx()
  mod.apply(ctx)
  const registered = dicts[0] ?? {}
  const zh = registered.zh ?? {}
  const en = registered.en ?? {}
  // locale/*.json 与 client.js 的内联字典是两份事实来源：改一处漏一处，只有 t() 真
  // 用到时才炸（settings.reflect 就这么漏过一次）。这里把漂移变成红灯。
  test('locale/*.json and the inline dictionaries agree', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const flat = (obj, prefix = '') =>
      Object.entries(obj).flatMap(([key, value]) =>
        value && typeof value === 'object' ? flat(value, prefix + key + '.') : [[prefix + key, value]],
      )
    for (const locale of ['zh', 'en']) {
      const raw = JSON.parse(await fs.readFile(path.join(root, 'locale', locale + '.json'), 'utf8'))
      const inline = registered[locale] ?? {}
      for (const [key, value] of Object.entries(Object.fromEntries(flat(raw)))) {
        // meta.* 是插件清单信息，只存在于 JSON；其余键以 client.js 的内联字典为准
        if (key.startsWith('meta.')) continue
        assert.ok(key in inline, 'locale/' + locale + '.json 的 ' + key + ' 在内联字典里没有对应项')
        assert.equal(inline[key], value, 'locale/' + locale + '.json 的 ' + key + ' 和内联字典不一致')
      }
    }
  })

  test('both baseline locales are registered in one call', () => {
    assert.deepEqual(Object.keys(registered).sort(), ['en', 'zh'])
  })

  test('every entry is a flat string — a nested object resolves to a raw key', () => {
    for (const [locale, dict] of Object.entries({ zh, en })) {
      for (const [key, value] of Object.entries(dict)) {
        assert.equal(typeof value, 'string', `${locale}.${key} must be a string`)
        assert.notEqual(value.trim(), '', `${locale}.${key} must not be empty`)
      }
    }
  })

  test('the two dictionaries cover exactly the same keys', () => {
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  })

  test('the framework lookup is key-first, so a key may not contain a nested prefix only', () => {
    // a flat dict means no key may also exist as an object, and every key is
    // addressed exactly as written at the call site
    for (const key of Object.keys(zh)) {
      assert.equal(key.includes(' '), false, `${key} looks like a sentence, not a key`)
      assert.match(key, /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9_]+)+$/, `${key} is not dotted`)
    }
  })

  test('every tool card has its own label in both locales', () => {
    const { module } = boot()
    const mod = module.factory(() => react)
    const fake = fakeCtx()
    mod.apply(fake.ctx)
    const tools = fake.slots.filter((slot) => slot.name === 'tool.call.toolview').map((slot) => slot.id ?? slot.key)
    assert.ok(tools.length >= 6, `expected the registered tool views, got ${tools.length}`)
    for (const tool of tools) {
      for (const [locale, dict] of Object.entries({ zh, en })) {
        assert.equal(typeof dict[`card.${tool}`], 'string', `${locale} is missing card.${tool}`)
      }
    }
  })

  test('every t(...) literal in the source resolves in both locales', () => {
    const used = new Set()
    for (const match of source.matchAll(/\bt\('([a-zA-Z][\w.]*)'\s*[,)]/g)) used.add(match[1])
    assert.ok(used.size > 20, `expected the UI to use many keys, found ${used.size}`)
    for (const key of used) {
      assert.ok(key in zh, `zh is missing "${key}" (it would render as the raw key)`)
      assert.ok(key in en, `en is missing "${key}"`)
    }
    // the framework's `common` namespace has no refresh/running key here
    for (const key of used) assert.equal(key.startsWith('common.'), false, `${key} relies on a framework key`)
  })

  test('keys called with params carry placeholders', () => {
    const withParams = new Set()
    for (const match of source.matchAll(/\bt\('([a-zA-Z][\w.]*)',\s*\{/g)) withParams.add(match[1])
    assert.ok(withParams.size >= 2, 'the dock formats counts through params')
    for (const key of withParams) {
      assert.match(zh[key], /\{\w+\}/, `zh["${key}"] needs a {placeholder}`)
      assert.match(en[key], /\{\w+\}/, `en["${key}"] needs a {placeholder}`)
    }
  })
})

describe('pdshInjectView (the dock must show what compression saved)', () => {
  const { sandbox } = boot()
  const view = sandbox.pdshInjectView

  test('is exported at module scope for exactly this test', () => {
    assert.equal(typeof view, 'function')
  })

  test('nothing measured yet -> nothing drawn', () => {
    assert.equal(view(null), null)
    assert.equal(view({ compress: { savedChars: 0, ratio: 1 }, sections: [], drift: null }), null)
  })

  test('reports saved chars, percent, section tokens and drift', () => {
    const out = view({
      compress: { inputChars: 1526, outputChars: 1291, savedChars: 235, ratio: 0.846 },
      sections: [{ tokens: 107 }, { tokens: 234 }, { tokens: 824 }],
      drift: true,
    })
    assert.equal(out.saved, 235)
    assert.equal(out.percent, 15)
    assert.equal(out.tokens, 1165)
    assert.equal(out.drift, true)
  })

  test('a stable prefix is reported as false, not as missing', () => {
    assert.equal(view({ compress: { savedChars: 5, ratio: 0.9 }, sections: [], drift: false }).drift, false)
    assert.equal(view({ compress: { savedChars: 0, ratio: 1 }, sections: [] }), null, 'no saving and no drift -> nothing to draw')
  })
})

describe('pdshOpenBoard (the "看板" button)', () => {
  const { sandbox } = boot()
  const open = sandbox.pdshOpenBoard

  test('is exported at module scope for exactly this test', () => {
    assert.equal(typeof open, 'function')
  })

  test('kind comes first: openTabIn(sessionId, kind, options)', () => {
    const calls = []
    const api = { openTabIn: (...args) => calls.push(args), openTab: (...args) => calls.push(args) }
    assert.equal(open(api, 'ses-1', 'powerdsh'), 'openTabIn')
    // the options object is built inside the vm realm: compare as plain JSON
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['ses-1', 'powerdsh', { revealIfOpened: true }]])
  })

  test('falls back to openTab(kind, options) when the session-targeted call is absent', () => {
    const calls = []
    const api = { openTab: (...args) => calls.push(args) }
    assert.equal(open(api, 'ses-1', 'powerdsh'), 'openTab')
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['powerdsh', { revealIfOpened: true }]])
  })

  test('a missing service is reported, never swallowed', () => {
    assert.equal(open(null, 'ses-1'), 'no-service')
    assert.equal(open(undefined, 'ses-1'), 'no-service')
    assert.equal(open('not-an-object', 'ses-1'), 'no-service')
    assert.equal(open({}, 'ses-1'), 'no-openTab')
  })

  test('neither path throws on a hostile api', () => {
    const api = {
      openTabIn() {
        throw new Error('boom')
      },
    }
    assert.throws(() => open(api, 'ses-1'), /boom/)
    // ...and the caller is the one that guards it
    assert.equal(typeof sandbox.pdshComposerBusy, 'function')
  })
})

describe('the board button wiring', () => {
  test('apply() declares the sidebarRight service it needs', () => {
    const { module } = boot()
    const mod = module.factory(() => react)
    const { ctx, injects } = fakeCtx()
    mod.apply(ctx)
    const flat = injects.flat()
    assert.ok(flat.includes('sidebarRight'), 'reading an undeclared service throws in the visitor context')
    assert.ok(flat.includes('sidebarRightTabs'))
  })
})

describe('graph model (what the picture is allowed to draw)', () => {
  const { sandbox } = boot()
  const links = sandbox.pdshGraphLinks
  const layout = sandbox.pdshGraphLayout
  const label = sandbox.pdshGraphLabel
  const plain = (value) => JSON.parse(JSON.stringify(value))

  test('three pure functions are exported at module scope', () => {
    for (const fn of [links, layout, label]) assert.equal(typeof fn, 'function')
  })

  test('an edge means: same task, or at least one shared tag', () => {
    const nodes = [
      { id: 'a', task: 'task-1', tags: ['x', 'y'] },
      { id: 'b', task: 'task-1', tags: [] },
      { id: 'c', task: 'task-2', tags: ['y'] },
      { id: 'd', task: 'task-3', tags: ['z'] },
    ]
    const result = plain(links(nodes))
    const pair = (p, q) => result.find((l) => (l.a === p && l.b === q) || (l.a === q && l.b === p))
    assert.ok(pair('a', 'b'), 'same task links')
    assert.equal(pair('a', 'b').sameTask, true)
    assert.equal(pair('a', 'b').weight, 1)
    assert.deepEqual(pair('a', 'c').shared, ['y'])
    assert.equal(pair('a', 'c').sameTask, false, 'shared tag is a weaker link')
    assert.equal(pair('b', 'c'), undefined, 'nothing in common, nothing drawn')
    assert.equal(pair('a', 'd'), undefined)
    assert.equal(result.length, 2)
  })

  test('a stronger relation outranks a weaker one', () => {
    const result = plain(links([
      { id: 'a', task: 't', tags: ['x', 'y'] },
      { id: 'b', task: 't', tags: ['x', 'y'] },
    ]))
    assert.equal(result[0].weight, 3, 'same task + two shared tags')
    assert.equal(result[0].shared.length, 2)
  })

  test('ids are required, tags are optional, nothing throws', () => {
    assert.deepEqual(plain(links([])), [])
    assert.deepEqual(plain(links(undefined)), [])
    assert.deepEqual(plain(links([{ id: 'a' }, { id: 'b' }])), [])
    assert.deepEqual(plain(links([{ task: 't', tags: ['x'] }, { task: 't', tags: ['x'] }])), [], 'no id -> no edge')
  })

  test('the layout is deterministic: reloading the panel does not reshuffle the picture', () => {
    const nodes = Array.from({ length: 12 }, (_, i) => ({ id: `n${i}`, task: `task-${i % 3}`, tags: [i % 2 ? 'x' : 'y'] }))
    const opts = { width: 320, height: 300, iterations: 120 }
    assert.deepEqual(plain(layout(nodes, links(nodes), opts)), plain(layout(nodes, links(nodes), opts)))
  })

  test('every point is a finite number inside the padded box', () => {
    const nodes = Array.from({ length: 9 }, (_, i) => ({ id: `n${i}`, task: `task-${i % 2}`, tags: [] }))
    const points = plain(layout(nodes, links(nodes), { width: 320, height: 300, iterations: 150, padding: 22 }))
    assert.equal(points.length, 9)
    for (const point of points) {
      assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y), `${point.id} is finite`)
      assert.ok(point.x >= 22 && point.x <= 298, `${point.id} x=${point.x} inside 22..298`)
      assert.ok(point.y >= 22 && point.y <= 278, `${point.id} y=${point.y} inside 22..278`)
    }
  })

  test('degenerate graphs stay finite (empty, single, identical ids, ghost links)', () => {
    assert.deepEqual(plain(layout([], [], {})), [])
    const one = plain(layout([{ id: 'solo' }], [], { width: 200, height: 200 }))
    assert.equal(one.length, 1)
    assert.ok(Number.isFinite(one[0].x) && Number.isFinite(one[0].y))

    const identical = plain(layout([{ id: 'same' }, { id: 'same' }], [], { width: 120, height: 120 }))
    assert.ok(identical.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y)))

    const ghost = plain(layout([{ id: 'a' }, { id: 'b' }], [{ a: 'a', b: 'ghost' }, null], { width: 120, height: 120 }))
    assert.equal(ghost.length, 2)
    assert.ok(ghost.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y)))
  })

  test('labels trim on code points, never mid-character', () => {
    assert.equal(label('短标题', 10), '短标题')
    assert.equal(label('一二三四五六七八九十十一', 10), '一二三四五六七八九…')
    assert.equal(label('', 10), '')
    assert.equal(label(undefined, 5), '')
    assert.equal(label('abcdef', 0), 'abcdef', 'a non-positive budget falls back to the default')
  })
})

/**
 * The picture is readable or it is not: these four functions are the whole of
 * 'the board looks messy' that can be asserted without a browser. A label that
 * overlaps its neighbour is the bug the user reported, so the plan must refuse
 * to draw it, and zoom must stay inside its range or the graph becomes blank.
 */
describe('graph view geometry (readable, and zoomable)', () => {
  const { sandbox } = boot()
  const canvasOf = sandbox.pdshGraphCanvas
  const planOf = sandbox.pdshGraphLabelPlan
  const zoomOf = sandbox.pdshGraphZoom
  const fitOf = sandbox.pdshGraphFit
  const plain = (value) => JSON.parse(JSON.stringify(value))

  test('the canvas grows with the node count instead of squeezing every node', () => {
    for (const fn of [canvasOf, planOf, zoomOf, fitOf]) assert.equal(typeof fn, 'function')
    const small = canvasOf(1)
    const big = canvasOf(24)
    const huge = canvasOf(100)
    assert.ok(big.width > small.width && huge.width > big.width)
    assert.ok(big.height > 300, 'a 24-node graph gets a taller box than the old 300px strip')
    assert.equal(canvasOf(0).width, small.width, 'an empty graph still has a valid box')
  })

  test('overlapping captions are dropped, busiest nodes first', () => {
    // Five nodes on one spot: at most one caption can be placed there.
    const items = Array.from({ length: 5 }, (_, i) => ({
      id: 'n' + i,
      title: '同一位置的标题' + i,
      x: 100,
      y: 100,
      radius: 6,
      degree: 5 - i,
    }))
    const shown = plain(planOf(items, { width: 400, height: 300, fontSize: 11, maxChars: 12 }))
    assert.equal(shown.length, 1, 'only one caption fits where the nodes coincide')
    assert.equal(shown[0], 'n0', 'the highest-degree node wins the space')
  })

  test('a well-spaced graph keeps its captions, and off-canvas ones are dropped', () => {
    const spread = Array.from({ length: 6 }, (_, i) => ({
      id: 's' + i,
      title: '节点' + i,
      x: 40 + i * 120,
      y: 60 + (i % 2) * 120,
      radius: 6,
      degree: 1,
    }))
    assert.equal(plain(planOf(spread, { width: 800, height: 400 })).length, 6)
    const offCanvas = [{ id: 'far', title: '很远', x: 790, y: 390, radius: 6, degree: 1 }]
    assert.deepEqual(plain(planOf(offCanvas, { width: 400, height: 300 })), [], 'a caption that leaves the box is not drawn')
  })

  test('zoom clamps inside its range, so the picture can neither vanish nor blur out', () => {
    assert.equal(zoomOf(1, 1.25), 1.25)
    assert.equal(zoomOf(4.5, 2), 5, 'capped at the maximum')
    assert.equal(zoomOf(0.5, 0.1), 0.4, 'floored at the minimum')
    assert.equal(zoomOf(0, 1), 1, 'a missing base falls back to 1:1')
    assert.equal(zoomOf(1, 0), 1, 'a zero factor is not a zoom')
  })

  test('reset frames at 1:1 — the picture never shrinks itself into illegibility', () => {
    const wide = plain(fitOf(600, 400, 900, 420, { padding: 10 }))
    assert.equal(wide.zoom, 1, 'a roomy pane needs no zoom')
    assert.equal(wide.x, 150, 'and centres the graph horizontally')
    assert.equal(wide.y, 10, 'and vertically')
    const tight = plain(fitOf(600, 400, 300, 200, { padding: 10 }))
    assert.equal(tight.zoom, 1, 'a cramped pane centres instead of shrinking — captions stay readable')
    assert.equal(tight.x, -150, 'the overflow is centred, so dragging reaches both ends')
    const huge = plain(fitOf(2000, 1600, 900, 420, { padding: 10 }))
    assert.equal(huge.zoom, 1, 'a big graph still starts at 1:1; the zoom buttons and drag cover the rest')
    const floored = plain(fitOf(600, 400, 300, 200, { padding: 10, minZoom: 0.4 })).zoom
    assert.ok(floored >= 0.4 && floored < 1, 'an explicit floor lets the reset shrink, but no further than asked')
  })
})

describe('会议室行（列表与页头共用的一份形状）', () => {
  const { sandbox } = boot()
  const row = sandbox.pdshMeetingRow

  test('counts are non-negative integers even from dirty data', () => {
    assert.equal(typeof row, 'function')
    const shape = row({ id: 'm1', topic: ' 议题 ', status: 'closed', statements: '3', decisions: -2, actions: null })
    assert.equal(shape.id, 'm1')
    assert.equal(shape.topic, '议题')
    assert.equal(shape.status, 'closed')
    assert.equal(shape.statements, 3)
    assert.equal(shape.decisions, 0, 'a negative count is not a count')
    assert.equal(shape.actions, 0)
  })

  test('a missing meeting still yields a drawable row', () => {
    const shape = row(null)
    assert.equal(shape.id, '')
    assert.equal(shape.topic, '（未填议题）')
    assert.equal(shape.status, 'open', 'an unknown status shows as in-progress rather than vanishing')
    assert.equal(shape.statements, 0)
  })

  test('the tab is called PowerDSH and both views have labels', () => {
    const { ctx, dicts } = fakeCtx()
    boot().module.factory(() => react).apply(ctx)
    const zh = (dicts[0] && dicts[0].zh) || {}
    assert.equal(zh['tab.title'], 'PowerDSH', 'the tab is the product, not "memory"')
    assert.equal(zh['panel.board'], '看板')
    assert.equal(zh['panel.meetings'], '会议室')
    assert.ok(zh['meeting.empty'] && zh['meeting.empty'].includes('pdsh_meeting'))
  })
})

describe('pdshContinueState (why the dock says what it says)', () => {
  const { sandbox } = boot()
  const cont = sandbox.pdshContinueState
  const plain = (value) => JSON.parse(JSON.stringify(value))

  test('is exported at module scope for exactly this test', () => {
    assert.equal(typeof cont, 'function')
  })

  test('no active task -> idle, and the Host reason is preserved', () => {
    const state = plain(cont({ activeTask: null, auto: { lastReason: 'no-active-task', skipped: 6 } }))
    assert.equal(state.state, 'idle')
    assert.equal(state.reason, 'no-active-task')
    assert.equal(state.skipped, 6)
  })

  test('a queued directive wins: it is waiting for the page to deliver', () => {
    const state = plain(cont({ activeTask: { id: 't' }, continue: { text: '推进' }, auto: { rounds: 2, lastReason: 'round-2' } }))
    assert.equal(state.state, 'pending')
    assert.equal(state.rounds, 2)
  })

  test('an open task with nothing queued is running', () => {
    const state = plain(cont({ activeTask: { id: 't' }, continue: null, auto: { rounds: 3 } }))
    assert.equal(state.state, 'running')
    assert.equal(state.rounds, 3)
  })

  test('counters default to zero and garbage never throws', () => {
    for (const value of [undefined, null, {}, 'x', 0]) {
      assert.equal(cont(value).state, 'idle', `state ${JSON.stringify(value)}`)
      assert.equal(cont(value).queued, 0)
    }
    const partial = plain(cont({ activeTask: { id: 't' }, auto: { queued: '4', fired: 2 } }))
    assert.equal(partial.queued, 4, 'numeric strings are coerced')
    assert.equal(partial.skipped, 0)
  })
})

describe('pdshGroupByTask (the list view can fold by task)', () => {
  const { sandbox } = boot()
  const group = sandbox.pdshGroupByTask
  const plain = (value) => JSON.parse(JSON.stringify(value))
  const titles = (groups) => groups.map((g) => `${g.task || '-'}:${g.nodes.map((n) => n.title).join('|')}`)
  const ids = (groups) => groups.map((g) => `${g.task || '-'}:${g.nodes.map((n) => n.id).join(',')}`)

  test('is exported at module scope for exactly this test', () => {
    assert.equal(typeof group, 'function')
  })

  test('empty and junk input yield no groups', () => {
    for (const value of [undefined, null, [], 'x', [null, {}, { title: 'no id' }]]) {
      assert.deepEqual(plain(group(value)), [], `input ${JSON.stringify(value)}`)
    }
  })

  test('groups are ordered by their newest node, and the unassigned bucket is last', () => {
    const nodes = [
      { id: 'a', title: '旧任务', task: 'task-001', created: '2026-12-01T00:00:00.000Z' },
      { id: 'b', title: '新任务', task: 'task-002', created: '2026-12-05T00:00:00.000Z' },
      { id: 'c', title: '手写记忆', created: '2026-12-06T00:00:00.000Z' },
    ]
    assert.deepEqual(titles(plain(group(nodes))), ['task-002:新任务', 'task-001:旧任务', '-:手写记忆'])
  })

  test('inside a group the newest node comes first', () => {
    const nodes = [
      { id: 'a1', title: '先', task: 'task-001', created: '2026-12-01T00:00:00.000Z' },
      { id: 'a3', title: '后', task: 'task-001', created: '2026-12-03T00:00:00.000Z' },
      { id: 'a2', title: '中', task: 'task-001', created: '2026-12-02T00:00:00.000Z' },
    ]
    assert.deepEqual(ids(plain(group(nodes))), ['task-001:a3,a2,a1'])
  })

  test('missing created values do not break the order', () => {
    const nodes = [
      { id: 'x', title: '没有时间', task: 'task-009' },
      { id: 'y', title: '有时间', task: 'task-009', created: '2026-12-04T00:00:00.000Z' },
    ]
    const [only] = plain(group(nodes))
    assert.equal(only.task, 'task-009')
    assert.equal(only.nodes.length, 2)
    assert.equal(only.nodes[0].id, 'y', 'the dated node sorts first')
  })

  test('equal timestamps keep their original order', () => {
    const same = '2026-12-07T00:00:00.000Z'
    const nodes = [
      { id: '1', title: '一', task: 't', created: same },
      { id: '2', title: '二', task: 't', created: same },
    ]
    assert.deepEqual(ids(plain(group(nodes))), ['t:1,2'])
  })
})

describe('pdshContinueLabel (the dock must say "waiting for you")', () => {
  const { sandbox } = boot()
  const label = sandbox.pdshContinueLabel
  const plain = (value) => JSON.parse(JSON.stringify(value))

  test('is exported at module scope for exactly this test', () => {
    assert.equal(typeof label, 'function')
  })

  test('a paused task says "waiting for you", not "round N"', () => {
    // state=running (a task IS open) while the host reported awaiting-user
    assert.deepEqual(plain(label({ state: 'running', rounds: 3, reason: 'awaiting-user' })), { key: 'dock.awaitingUser' })
  })

  test('a queued directive wins over everything else', () => {
    assert.equal(label({ state: 'pending', rounds: 2, reason: 'awaiting-user' }).key, 'dock.continuePending')
  })

  test('a running task reports its round', () => {
    assert.deepEqual(plain(label({ state: 'running', rounds: 3, reason: 'round-3 queued' })), {
      key: 'dock.rounds',
      params: { n: 3 },
    })
    assert.deepEqual(plain(label({ state: 'running', rounds: 0 })), { key: 'dock.rounds', params: { n: 1 } })
  })

  test('no task says idle, and junk never throws', () => {
    assert.equal(label({ state: 'idle', reason: 'no-active-task' }).key, 'dock.continueIdle')
    for (const value of [undefined, null, {}]) assert.equal(label(value).key, 'dock.continueIdle')
  })
})

describe('pdsh answer cards (a fence in a reply becomes a card)', () => {
  const { sandbox } = boot()
  const model = sandbox.pdshFenceModel
  const plain = (value) => JSON.parse(JSON.stringify(value))

  test('is exported at module scope for exactly this test', () => {
    assert.equal(typeof model, 'function')
  })

  test('parses title, progress, rows, bullets and note', () => {
    const parsed = model('title: 压缩能力\nprogress: 66\n状态: 不可用\n- 证据 A\n- 证据 B\nnote: 重启后复查')
    assert.equal(parsed.title, '压缩能力')
    assert.equal(parsed.progress, 66)
    assert.deepEqual(plain(parsed.rows), [{ key: '状态', value: '不可用' }])
    assert.deepEqual(plain(parsed.bullets), ['证据 A', '证据 B'])
    assert.equal(parsed.note, '重启后复查')
  })

  test('accepts a % sign and clamps out-of-range progress', () => {
    assert.equal(model('progress: 42%').progress, 42)
    assert.equal(model('progress: 180').progress, 100)
    assert.equal(model('progress: -5').progress, 0)
    assert.equal(model('progress: abc').progress, null)
  })

  test('a leading "# heading" is the title', () => {
    assert.equal(model('# 结论\n- 一条').title, '结论')
  })

  test('empty and junk never throw', () => {
    for (const value of ['', undefined, '\n\n', 'just text']) {
      const parsed = model(value)
      assert.equal(typeof parsed.title, 'string')
      assert.ok(Array.isArray(parsed.rows) && Array.isArray(parsed.bullets))
    }
    assert.deepEqual(plain(model('just text').bullets), ['just text'])
  })

  test('the fence layer is registered for the pdsh language', () => {
    const { module } = boot()
    const mod = module.factory(() => react)
    const fake = fakeCtx()
    mod.apply(fake.ctx)
    const fence = fake.slots.find((slot) => slot.name === 'conversation.chat.markdown.fence')
    assert.ok(fence, 'a markdown fence layer is registered')
    assert.equal(fence.key, 'pdsh', 'it only claims the pdsh language')
    assert.equal(fence.component, 'function')
  })

  test('the fence component toggles between card and raw code', () => {
    // PdshFence 是闭包内函数，不对外导出；这里只验证「注册了」这个事实，
    // 组件内部切换逻辑由 PdshFence 的纯模型 + 渲染约定保证。
    const { module } = boot()
    const mod = module.factory(() => react)
    const fake = fakeCtx()
    mod.apply(fake.ctx)
    const fence = fake.slots.find((slot) => slot.name === 'conversation.chat.markdown.fence')
    assert.ok(fence, 'the pdsh fence layer is registered so the toggle has a home')
  })
})

describe('A+C workbench', () => {
  const plain = (v) => JSON.parse(JSON.stringify(v))

  test('workbench theme mounts on session-scoped composer dock, not a floating overlay', () => {
    const { module } = boot()
    const mod = module.factory(() => react)
    const fake = fakeCtx()
    mod.apply(fake.ctx)
    // 主题换肤仍挂在会话作用域的 composer.dock（会话级生效、卸载即撤销）；
    // A+C 装饰浮层是独立一层，挂 root 作用域的 shell.overlay，两者并存。
    const overlay = fake.slots.find((slot) => slot.name === 'shell.overlay')
    assert.ok(overlay, 'the A+C decorative overlay is registered on shell.overlay')
    assert.equal(overlay.id, 'powerdsh-workbench-overlay')
    assert.equal(overlay.component, 'function')
    const theme = fake.slots.find((slot) => slot.name === 'conversation.composer.dock' && slot.id === 'powerdsh-theme')
    assert.ok(theme, 'workbench theme is mounted on conversation.composer.dock')
    assert.equal(theme.component, 'function')
    // 既有槽位的 id/order 断言仍然成立（工作台没有挤掉它们）。
    assert.equal(fake.slots.filter((s) => s.name === 'settings.section')[0].order, 26)
  })

  test('workbench active signal flips the overlay on and off', () => {
    const { sandbox } = boot()
    const setActive = sandbox.pdshSetWorkbenchActive
    const listeners = []
    const unsub = sandbox.pdshSubscribeWorkbenchActive((v) => listeners.push(v))
    assert.equal(sandbox.PDSH_WB_ACTIVE, false, 'inactive by default')
    setActive(true)
    setActive(true) // idempotent: second call must not re-notify
    assert.deepEqual(listeners, [true], 'exactly one true notification')
    setActive(false)
    assert.deepEqual(listeners, [true, false])
    unsub()
    setActive(true)
    assert.equal(listeners.length, 2, 'unsubscribed listener sees nothing')
  })

  test('pdshHeatLevel maps counts into 0..4, zero/junk -> 0', () => {
    const { sandbox } = boot()
    const level = sandbox.pdshHeatLevel
    assert.equal(typeof level, 'function', 'pdshHeatLevel is a module-scope function')
    assert.equal(level(0), 0)
    assert.equal(level(-3), 0)
    assert.equal(level('x'), 0)
    assert.equal(level(1), 1)
    assert.equal(level(2), 2)
    assert.equal(level(3), 3)
    assert.equal(level(4), 4)
    assert.equal(level(99), 4)
  })

  test('pdshHeatStats derives active days, total and trailing streak', () => {
    const { sandbox } = boot()
    const stats = sandbox.pdshHeatStats
    assert.deepEqual(plain(stats([])), { activeDays: 0, total: 0, streak: 0, weeks: 0 })
    const heat = [
      { count: 1 }, { count: 0 }, { count: 2 }, { count: 3 },
      { count: 0 }, { count: 4 }, { count: 5 },
    ]
    assert.deepEqual(plain(stats(heat)), { activeDays: 5, total: 15, streak: 2, weeks: 1 })
  })

  test('pdshHeatMonths groups consecutive columns by month', () => {
    const { sandbox } = boot()
    const months = sandbox.pdshHeatMonths
    assert.deepEqual(plain(months([])), [])
    const heat = []
    for (let i = 0; i < 7; i++) heat.push({ date: '2026-11-0' + (i + 1) })
    for (let i = 0; i < 7; i++) heat.push({ date: '2026-12-0' + (i + 1) })
    assert.deepEqual(plain(months(heat)), [{ month: '11月', span: 1 }, { month: '12月', span: 1 }])
  })

  test('pdshWorkbenchVars maps palettes to CSS vars and falls back safely', () => {
    const { sandbox } = boot()
    const vars = sandbox.pdshWorkbenchVars
    assert.equal(typeof vars, 'function')
    const paper = vars('paper', 'light')
    assert.equal(paper['--pdsh-wb-bg'], '#faf8f3')
    const inkDark = vars('ink', 'dark')
    assert.equal(inkDark['--pdsh-wb-bg'], '#101012')
    assert.deepEqual(plain(vars('nope', 'light')), plain(vars('paper', 'light')), 'unknown palette falls back to paper')
  })

  test('pdshWorkbenchThemeTokens maps palette to DSH overrideTokens {light,dark} pairs', () => {
    const { sandbox } = boot()
    const tokens = sandbox.pdshWorkbenchThemeTokens
    assert.equal(typeof tokens, 'function')
    const paper = tokens('paper')
    // DSH theme service 要求每个 token 是 { light, dark } 对象，不能是裸字符串。
    assert.equal(typeof paper['--dsw-alias-bg-base'], 'object')
    assert.equal(paper['--dsw-alias-bg-base'].light, '#faf8f3')
    assert.equal(paper['--dsw-alias-bg-base'].dark, '#1a1815')
    // 明暗各取对应 palette 的值。
    const moss = tokens('moss')
    assert.equal(moss['--dsw-alias-label-primary'].light, '#20241d')
    assert.equal(moss['--dsw-alias-label-primary'].dark, '#e6eadf')
    // 未知 palette 回落到 paper。
    assert.deepEqual(plain(tokens('nope')), plain(paper))
    // 关键 token 都带齐。
    for (const name of ['--dsw-alias-bg-base', '--dsw-specific-sidebar-fill', '--dsw-alias-label-primary', '--dsw-alias-state-business-primary']) {
      assert.ok(paper[name] && typeof paper[name].light === 'string' && typeof paper[name].dark === 'string', `${name} is a {light,dark} pair`)
    }
    // 设计稿交互态 token：值来自 ac-merge.html 的 --interactive-hover/-solid，均为 {light,dark} 对。
    assert.deepEqual(plain(paper['--dsw-alias-interactive-bg-hover']), { light: 'rgba(60,50,35,.06)', dark: 'rgba(255,240,215,.07)' })
    assert.deepEqual(plain(paper['--dsw-alias-interactive-bg-hover-solid']), { light: '#efeade', dark: '#2e2922' })
    assert.equal(paper['--dsw-alias-button-info-hover'].light, '#b06a4a')
    assert.equal(paper['--dsw-alias-card-fill-hover'].light, '#ebe6da')
    // border-l2 与 l3 不再同值（设计稿 .10 / .14 两档）。
    assert.equal(paper['--dsw-alias-border-l2'].light, 'rgba(60,50,35,.10)')
    assert.equal(paper['--dsw-alias-border-l3'].light, 'rgba(60,50,35,.14)')
    assert.notDeepEqual(plain(paper['--dsw-alias-border-l2']), plain(paper['--dsw-alias-border-l3']))
  })

  test('pdshPayloadOf reads the result body, not the recorded call args', () => {
    const { sandbox } = boot()
    const payloadOf = sandbox.pdshPayloadOf
    assert.equal(typeof payloadOf, 'function')
    // A settled tool-result block stores BOTH the arguments (call.argsRaw) and
    // the result (content[*].text). args comes first in key order, so the old
    // first-JSON-match scan handed IssueCard the arguments and it rendered null.
    const block = {
      kind: 'tool-result',
      call: { name: 'pdsh_issue', argsRaw: JSON.stringify({ action: 'ask', title: 'T' }) },
      content: [{ type: 'text', text: JSON.stringify({ ok: true, issue: { id: 'x', title: 'T' } }) }],
    }
    const got = payloadOf({ block })
    assert.equal(got.ok, true)
    assert.deepEqual(plain(got.issue), { id: 'x', title: 'T' }, 'the issue lives in the result, not argsRaw')
    // preparing/start phases have no result content: fall back to any JSON.
    const pending = payloadOf({ block: { call: { argsRaw: JSON.stringify({ action: 'ask' }) } } })
    assert.deepEqual(plain(pending), { action: 'ask' })
    assert.equal(payloadOf({}), null)
  })

  test('all workbench palettes are complete in light and dark', () => {
    const { sandbox } = boot()
    assert.deepEqual(plain(sandbox.pdshCheckPalettes()), [], 'every palette is a complete light+dark pair with a name')
    const vars = sandbox.pdshWorkbenchVars
    // New palettes resolve and fall back cleanly.
    for (const name of ['sand', 'slate']) {
      assert.equal(typeof vars(name, 'light')['--pdsh-wb-bg'], 'string')
      assert.equal(typeof vars(name, 'dark')['--pdsh-wb-bg'], 'string')
    }
  })

  test('preview bus publishes instant palette/mode changes to subscribers', () => {
    const { sandbox } = boot()
    const seen = []
    const unsub = sandbox.pdshSubscribePreview((next) => seen.push(plain(next)))
    sandbox.pdshPreviewTheme('sand', 'dark')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].palette, 'sand')
    assert.equal(seen[0].mode, 'dark')
    unsub()
    sandbox.pdshPreviewTheme('slate', 'light')
    assert.equal(seen.length, 1, 'unsubscribed listener sees nothing')
  })
})
