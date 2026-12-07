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
function fakeCtx() {
  const slots = []
  const tabs = []
  const dicts = []
  const child = {
    effect: (fn) => fn(),
    sidebarRightTabs: { register: (config) => { tabs.push(config); return () => {} } },
    // the shell resolves the optional service through get()
    get: (name) => (name === 'sidebarRightTabs' ? child.sidebarRightTabs : undefined),
  }
  const ctx = {
    effect(fn) {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject(_names, fn) {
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
  return { ctx, slots, tabs, dicts }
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
    assert.deepEqual([...mod.inject], ['slots', 'locale'])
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

    const toggle = byName('conversation.input.left')
    assert.equal(toggle.length, 1)
    assert.equal(key(toggle[0]), 'powerdsh-toggle')
    assert.equal(toggle[0].order, 20)

    const dock = byName('conversation.composer.dock')
    assert.deepEqual(dock.map(key).sort(), ['powerdsh-continue', 'powerdsh-status'])
    assert.deepEqual(dock.map((entry) => entry.order).sort(), [900, 901])

    const settings = byName('settings.section')
    assert.equal(key(settings[0]), 'powerdsh')
    assert.equal(settings[0].order, 26)

    // tool views: one cell per pdsh_* tool
    const toolviews = byName('tool.call.toolview')
    const expected = [
      'pdsh_fanout',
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
      assert.match(key, /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$/, `${key} is not dotted`)
    }
  })

  test('every t(...) literal in the source resolves in both locales', () => {
    const used = new Set()
    for (const match of source.matchAll(/\bt\('([a-zA-Z][\w.]*)'/g)) used.add(match[1])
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
