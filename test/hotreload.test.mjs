import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  findProfileFor,
  hmrRoots,
  hmrStatus,
  listProfiles,
  parseYamlStringArray,
  patchHmrEntry,
  setHmr,
  withPatchHmrRoot,
} from '../host/hotreload.js'

async function makeHome({ patch = null, legacyRoot = null } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-hotreload-'))
  const pluginDir = path.join(home, 'plugin')
  await fs.mkdir(pluginDir, { recursive: true })
  const profileDir = path.join(home, 'profiles', 'desktop')
  await fs.mkdir(profileDir, { recursive: true })
  const pkg = { name: 'profile', dependencies: { powerdsh: 'link:' + pluginDir } }
  if (legacyRoot) pkg.dsh = { hmr: { root: [legacyRoot] } }
  await fs.writeFile(path.join(profileDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  if (patch !== null) await fs.writeFile(path.join(profileDir, 'cordis.patch.yml'), patch, 'utf8')
  return { home, pluginDir, profileDir }
}

const read = (dir, name) => fs.readFile(path.join(dir, name), 'utf8')

test('listProfiles finds profile directories', async () => {
  const { home } = await makeHome()
  const profiles = await listProfiles(home)
  assert.deepEqual(profiles.map((p) => p.name), ['desktop'])
})

test('findProfileFor matches the link: dependency that points at the plugin', async () => {
  const { home, pluginDir } = await makeHome()
  const found = await findProfileFor(home, pluginDir)
  assert.equal(found?.name, 'desktop')
  assert.equal(await findProfileFor(home, path.join(home, 'elsewhere')), null)
})

// 这一条是真实踩过的坑：HMR 只读 cordis.patch.yml 的 hmr 条目，不读 package.json。
test('hmr 默认关（没有 patch 条目），打开写的是 cordis.patch.yml 而不是 package.json', async () => {
  const { home, pluginDir, profileDir } = await makeHome({
    legacyRoot: '/written-by-the-old-buggy-version',
  })
  const before = await hmrStatus(home, pluginDir)
  assert.equal(before.enabled, false)
  assert.equal(before.hasEntry, false)
  // 旧位置写成「已打开」也不算数：那正是之前以为开了其实没开的原因。
  assert.deepEqual(before.legacyRoots, ['/written-by-the-old-buggy-version'])

  const on = await setHmr(home, pluginDir, true)
  assert.equal(on.ok, true)
  assert.equal(on.enabled, true)
  const patch = await read(profileDir, 'cordis.patch.yml')
  assert.match(patch, /^- id: hmr$/m)
  assert.match(patch, /^ {2}disabled: false$/m)
  assert.match(patch, /^ {4}root: \["/m)
  assert.ok(patch.includes(pluginDir))
  // 旧的错误位置被清掉，避免下次排查再被误导。
  const pkg = JSON.parse(await read(profileDir, 'package.json'))
  assert.deepEqual(hmrRoots(pkg), [])

  const after = await hmrStatus(home, pluginDir)
  assert.equal(after.enabled, true)
  assert.deepEqual(after.roots, [pluginDir])
  assert.equal(after.legacyRoots, undefined)
})

test('打开时把已禁用的 hmr 条目重新启用（写了 root 但 disabled: true 等于没开）', async () => {
  const { home, pluginDir, profileDir } = await makeHome({
    patch: ['- id: other', '  config: {}', '- id: hmr', '  disabled: true', '  config:', '    root: []', ''].join('\n'),
  })
  const on = await setHmr(home, pluginDir, true)
  assert.equal(on.enabled, true)
  const patch = await read(profileDir, 'cordis.patch.yml')
  assert.match(patch, /^- id: hmr\n {2}disabled: false\n {2}config:\n {4}root: \["/m)
  assert.match(patch, /^- id: other$/m)
})

test('关闭只移除本插件目录，别的 root 与其它条目原样保留', async () => {
  const { home, pluginDir, profileDir } = await makeHome()
  await setHmr(home, pluginDir, true)
  const patch = await read(profileDir, 'cordis.patch.yml')
  const withExtra = await setHmr(home, pluginDir, true)
  assert.equal(withExtra.enabled, true)
  await fs.writeFile(
    path.join(profileDir, 'cordis.patch.yml'),
    patch.replace(pluginDir, pluginDir + '", "C:\\\\other'), 'utf8',
  )
  const off = await setHmr(home, pluginDir, false)
  assert.equal(off.enabled, false)
  const after = JSON.parse(JSON.stringify(await hmrStatus(home, pluginDir)))
  assert.equal(after.enabled, false)
  assert.ok(!after.roots.includes(pluginDir))
  const text = await read(profileDir, 'cordis.patch.yml')
  assert.ok(!text.includes(pluginDir))
  assert.match(text, /^- id: hmr$/m)
})

test('patch 里 hmr 条目不存在时追加，不动已有内容', async () => {
  const before = '- id: ui-theme\n  config:\n    fontSize: 16\n'
  const { home, pluginDir, profileDir } = await makeHome({ patch: before })
  await setHmr(home, pluginDir, true)
  const after = await read(profileDir, 'cordis.patch.yml')
  assert.ok(after.startsWith(before.trimEnd()))
  assert.match(after, /- id: hmr\n {2}disabled: false\n {2}config:\n {4}root: \["/m)
})

test('跑两次打开是幂等的：root 里不会出现两份', async () => {
  const { home, pluginDir, profileDir } = await makeHome({ patch: '- id: hmr\n  config:\n    root: []\n' })
  await setHmr(home, pluginDir, true)
  await setHmr(home, pluginDir, true)
  const patch = await read(profileDir, 'cordis.patch.yml')
  assert.equal(patch.split(pluginDir).length - 1, 1)
  assert.deepEqual((await hmrStatus(home, pluginDir)).roots, [pluginDir])
})

test('parseYamlStringArray / patchHmrEntry 认内联数组、单引号、块数组与注释', () => {
  assert.deepEqual(parseYamlStringArray('["/a", "/b c"]'), ['/a', '/b c'])
  assert.deepEqual(parseYamlStringArray("['/a', '/b']"), ['/a', '/b'])
  assert.deepEqual(parseYamlStringArray('[]'), [])

  const block = [
    '- id: hmr',
    '  config:',
    '    root:',
    '      - /a',
    '      - "/b"   # 行尾注释',
    '- id: llm',
    '  config: {}',
  ].join('\n')
  const entry = patchHmrEntry(block)
  assert.deepEqual(entry.roots, ['/a', '/b'])
  assert.equal(entry.disabled, null)
  assert.equal(entry.hasRoot, true)

  const inline = patchHmrEntry('- id: hmr\n  disabled: false\n  config:\n    root: ["/x"]\n')
  assert.equal(inline.disabled, false)
  assert.deepEqual(inline.roots, ['/x'])

  // 条目不匹配任何形状时返回 null，不猜。
  assert.equal(patchHmrEntry('- id: hmrx\n  config:\n    root: ["/x"]\n'), null)
  assert.equal(withPatchHmrRoot('', ['/x']), '- id: hmr\n  disabled: false\n  config:\n    root: ["/x"]\n')
})
