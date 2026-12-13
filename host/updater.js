/**
 * 屏蔽 DSH 桌面版自身的更新。
 *
 * 桌面壳的更新器只在「打包版 + `resources/app-update.yml` 存在」时启用
 * （`enabled = () => app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml'))`），
 * 没有任何环境变量开关。所以唯一的关闭方式就是把那个文件挪走——挪到
 * `app-update.yml.disabled-by-powerdsh`，随时可以原样挪回来。
 *
 * 这是**安装目录**里的改动，不是工作区：重装/手动升级会把它带回来，
 * 那时再执行一次 block 即可。status 永远如实报告当前状态。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

export const UPDATE_FILE = 'app-update.yml'
export const BLOCKED_SUFFIX = '.disabled-by-powerdsh'

const clean = (value) => String(value ?? '').trim()

async function isDir(target) {
  try {
    return (await fs.stat(target)).isDirectory()
  } catch {
    return false
  }
}

async function isFile(target) {
  try {
    return (await fs.stat(target)).isFile()
  } catch {
    return false
  }
}

/** 候选安装根：环境变量优先，其次各平台常见位置。 */
export function installCandidates(env = process.env) {
  const roots = []
  const push = (value) => {
    const text = clean(value)
    if (text) roots.push(text)
  }
  push(env.DSH_DESKTOP_APP_DIR)
  push(env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'))
  push(env.PROGRAMFILES)
  push(env['PROGRAMFILES(X86)'])
  push('/Applications')
  push(env.HOME && path.join(env.HOME, '.local', 'share'))
  return roots
}

/**
 * 找出装了 DSH 的那一份：目录下必须同时有 `resources/app.asar` 与
 * `resources/app-update.yml`（或其被屏蔽后的名字）。找不到就返回 null，不猜。
 */
export async function findInstall(env = process.env) {
  for (const root of installCandidates(env)) {
    if (!(await isDir(root))) continue
    const names = await fs.readdir(root).catch(() => [])
    for (const name of names) {
      const appDir = path.join(root, name)
      const resources = path.join(appDir, 'resources')
      if (!(await isFile(path.join(resources, 'app.asar')))) continue
      const active = path.join(resources, UPDATE_FILE)
      const blocked = path.join(resources, `${UPDATE_FILE}${BLOCKED_SUFFIX}`)
      const hasActive = await isFile(active)
      const hasBlocked = await isFile(blocked)
      if (!hasActive && !hasBlocked) continue
      return { appDir, resources, active, blocked, exists: hasActive, alreadyBlocked: hasBlocked }
    }
  }
  return null
}

/** 当前状态：DSH 桌面更新是开着、被屏蔽了、还是这台机器上没找到安装。 */
export async function updateStatus(env = process.env) {
  const install = await findInstall(env)
  if (!install) {
    return { ok: true, found: false, blocked: false, reason: '没找到 DSH 桌面安装目录（可能不是桌面版，或装在别处）' }
  }
  return {
    ok: true,
    found: true,
    blocked: Boolean(install.alreadyBlocked && !install.exists),
    appDir: install.appDir,
    file: install.exists ? install.active : install.blocked,
    canBlock: install.exists,
    canRestore: !install.exists && install.alreadyBlocked,
  }
}

/**
 * 屏蔽或恢复。返回的报告永远包含「改的是哪个文件、改成什么」——
 * 这是安装目录里的动作，必须可回滚、可核对。
 */
export async function setUpdateBlocked(blocked, env = process.env) {
  const install = await findInstall(env)
  if (!install) return { ok: false, reason: '没找到 DSH 桌面安装目录' }

  if (blocked) {
    if (install.exists) {
      await fs.rename(install.active, install.blocked)
      return { ok: true, blocked: true, changed: true, from: install.active, to: install.blocked, note: '已屏蔽桌面更新：重装或手动升级会恢复，届时再执行一次。' }
    }
    if (install.alreadyBlocked) return { ok: true, blocked: true, changed: false, file: install.blocked, note: '已经是屏蔽状态。' }
    return { ok: false, reason: '安装目录里没有 app-update.yml，也没有被屏蔽的副本' }
  }

  if (install.exists) return { ok: true, blocked: false, changed: false, file: install.active, note: '更新本来就是开着的。' }
  if (install.alreadyBlocked) {
    await fs.rename(install.blocked, install.active)
    return { ok: true, blocked: false, changed: true, from: install.blocked, to: install.active, note: '已恢复桌面更新。' }
  }
  return { ok: false, reason: '没有可恢复的 app-update.yml' }
}

/** 一句话状态，给工具与面板共用。 */
export function describeUpdate(status) {
  if (!status?.found) return `桌面更新：${status?.reason ?? '未知'}`
  if (status.blocked) return `桌面更新：已屏蔽（${status.file}）`
  return `桌面更新：开着（${status.file}）`
}
