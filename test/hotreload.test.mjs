import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { findProfileFor, hmrRoots, hmrStatus, listProfiles, setHmr } from '../host/hotreload.js'

async function makeHome() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-hotreload-'))
  const pluginDir = path.join(home, 'plugin')
  await fs.mkdir(pluginDir, { recursive: true })
  const profileDir = path.join(home, 'profiles', 'desktop')
  await fs.mkdir(profileDir, { recursive: true })
  await fs.writeFile(
    path.join(profileDir, 'package.json'),
    JSON.stringify({ name: 'profile', dependencies: { powerdsh: 'link:' + pluginDir } }, null, 2) + '\n',
  )
  return { home, pluginDir, profileDir }
}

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

test('hmr starts off and enable writes the root with a backup', async () => {
  const { home, pluginDir, profileDir } = await makeHome()
  const before = await hmrStatus(home, pluginDir)
  assert.equal(before.enabled, false)
  const on = await setHmr(home, pluginDir, true)
  assert.equal(on.ok, true)
  assert.equal(on.enabled, true)
  const pkg = JSON.parse(await fs.readFile(path.join(profileDir, 'package.json'), 'utf8'))
  assert.ok(hmrRoots(pkg).some((root) => path.resolve(root) === path.resolve(pluginDir)))
  const files = await fs.readdir(profileDir)
  assert.ok(files.some((name) => name.startsWith('package.json.bak-')))
  assert.equal((await hmrStatus(home, pluginDir)).enabled, true)
})

test('disable removes the root and keeps other roots intact', async () => {
  const { home, pluginDir, profileDir } = await makeHome()
  await setHmr(home, pluginDir, true)
  const pkgFile = path.join(profileDir, 'package.json')
  const pkg = JSON.parse(await fs.readFile(pkgFile, 'utf8'))
  pkg.dsh.hmr.root.push('/some/other/plugin')
  await fs.writeFile(pkgFile, JSON.stringify(pkg, null, 2) + '\n')
  const off = await setHmr(home, pluginDir, false)
  assert.equal(off.enabled, false)
  const after = JSON.parse(await fs.readFile(pkgFile, 'utf8'))
  assert.deepEqual(hmrRoots(after), ['/some/other/plugin'])
})