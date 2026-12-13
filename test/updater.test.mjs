import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { BLOCKED_SUFFIX, UPDATE_FILE, describeUpdate, findInstall, setUpdateBlocked, updateStatus } from '../host/updater.js'

/** 造一个假的安装目录：<root>/<App>/resources/{app.asar,app-update.yml} */
async function fakeInstall({ withUpdate = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-install-'))
  // installCandidates 在 Windows 上把 LOCALAPPDATA 与 Programs 拼起来，所以假安装也要在那一层。
  const resources = path.join(root, 'Programs', 'DSH App', 'resources')
  await fs.mkdir(resources, { recursive: true })
  await fs.writeFile(path.join(resources, 'app.asar'), 'not really an asar')
  if (withUpdate) await fs.writeFile(path.join(resources, UPDATE_FILE), 'provider: generic\n')
  return { root, resources, env: { LOCALAPPDATA: root } }
}

test('找到安装目录并报告更新开着', async () => {
  const { root, resources, env } = await fakeInstall()
  try {
    const install = await findInstall(env)
    assert.ok(install, '找到安装')
    assert.equal(install.resources, resources)
    const status = await updateStatus(env)
    assert.equal(status.found, true)
    assert.equal(status.blocked, false)
    assert.equal(status.canBlock, true)
    assert.match(describeUpdate(status), /开着/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('block 只是改名：文件还在，名字变了；restore 原样改回', async () => {
  const { root, resources, env } = await fakeInstall()
  try {
    const blocked = await setUpdateBlocked(true, env)
    assert.equal(blocked.ok, true)
    assert.equal(blocked.changed, true)
    assert.equal(await fs.readFile(path.join(resources, UPDATE_FILE), 'utf8').catch(() => null), null, '原文件已不在')
    assert.match(await fs.readFile(path.join(resources, `${UPDATE_FILE}${BLOCKED_SUFFIX}`), 'utf8'), /provider: generic/)

    const status = await updateStatus(env)
    assert.equal(status.blocked, true)
    assert.equal(status.canRestore, true)
    assert.match(describeUpdate(status), /已屏蔽/)

    // 再屏蔽一次是幂等的
    const again = await setUpdateBlocked(true, env)
    assert.equal(again.changed, false)

    const restored = await setUpdateBlocked(false, env)
    assert.equal(restored.changed, true)
    assert.match(await fs.readFile(path.join(resources, UPDATE_FILE), 'utf8'), /provider: generic/)
    assert.equal((await updateStatus(env)).blocked, false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('没有 app-update.yml 的安装不算 DSH 桌面安装（不猜）', async () => {
  const { root, env } = await fakeInstall({ withUpdate: false })
  try {
    assert.equal(await findInstall(env), null)
    const status = await updateStatus(env)
    assert.equal(status.found, false)
    assert.match(describeUpdate(status), /没找到/)
    const result = await setUpdateBlocked(true, env)
    assert.equal(result.ok, false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('找错根目录时如实报告，不会误改别的文件', async () => {
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-empty-'))
  try {
    const status = await updateStatus({ LOCALAPPDATA: empty })
    assert.equal(status.found, false)
  } finally {
    await fs.rm(empty, { recursive: true, force: true })
  }
})
