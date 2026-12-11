/**
 * 本地热刷新开关：DSH 的 loader 支持 hmr.root（profile 里那一行默认是空数组）。
 * 我们能做的是「把本插件目录写进那个 root」，之后 host/ 改动由宿主热刷新，
 * 不必每次重启。写入前备份 profile 的 package.json；schema 不认时不要伪造成功。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { readJson, writeJson } from './core.js'

/** 列出 profile 目录（<DSH_HOME>/profiles/*）。 */
export async function listProfiles(dshHomePath) {
  const dir = path.join(dshHomePath, 'profiles')
  const names = await fs.readdir(dir).catch(() => [])
  const out = []
  for (const name of names) {
    const dirPath = path.join(dir, name)
    const stat = await fs.stat(dirPath).catch(() => null)
    if (stat && stat.isDirectory()) out.push({ name, dir: dirPath })
  }
  return out
}

/** 找出哪个 profile 依赖了本插件（link: 或普通依赖）。 */
export async function findProfileFor(dshHomePath, pluginDir) {
  const wanted = path.resolve(pluginDir).toLowerCase()
  for (const profile of await listProfiles(dshHomePath)) {
    const pkg = await readJson(path.join(profile.dir, 'package.json'), null)
    const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }
    const spec = String(deps.powerdsh ?? '')
    if (!spec) continue
    if (spec.startsWith('link:') || spec.startsWith('file:')) {
      const target = path.resolve(profile.dir, spec.replace(/^(link:|file:)/, ''))
      if (target.toLowerCase() === wanted) return { ...profile, pkg }
    }
    if (spec === 'powerdsh' || spec.includes('powerdsh-plugin')) return { ...profile, pkg }
  }
  return null
}

export function hmrRoots(pkg) {
  const root = pkg?.dsh?.hmr?.root
  if (!Array.isArray(root)) return []
  return root.map((item) => String(item))
}

/** 状态：当前 profile 的 hmr.root 是否已包含本插件目录。 */
export async function hmrStatus(dshHomePath, pluginDir) {
  const profile = await findProfileFor(dshHomePath, pluginDir)
  if (!profile) return { ok: false, reason: 'no profile depends on this plugin' }
  const wanted = path.resolve(pluginDir)
  const roots = hmrRoots(profile.pkg)
  const enabled = roots.some((item) => path.resolve(profile.dir, item).toLowerCase() === wanted.toLowerCase())
  return { ok: true, profile: profile.name, dir: profile.dir, enabled, roots, pluginDir: wanted }
}

/** 打开/关闭：只改 profile 的 package.json 里 dsh.hmr.root，并保留备份。 */
export async function setHmr(dshHomePath, pluginDir, on) {
  const profile = await findProfileFor(dshHomePath, pluginDir)
  if (!profile) return { ok: false, reason: 'no profile depends on this plugin' }
  const file = path.join(profile.dir, 'package.json')
  const pkg = { ...(profile.pkg ?? {}) }
  const wanted = path.resolve(pluginDir)
  const roots = hmrRoots(pkg).filter((item) => path.resolve(profile.dir, item).toLowerCase() !== wanted.toLowerCase())
  if (on) roots.push(wanted)
  const hmr = { ...(pkg.dsh?.hmr ?? {}), root: roots }
  pkg.dsh = { ...(pkg.dsh ?? {}), hmr }
  const backup = file + '.bak-' + Date.now()
  try {
    await fs.writeFile(backup, JSON.stringify(profile.pkg ?? {}, null, 2) + '\n', 'utf8')
    await writeJson(file, pkg)
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
  return {
    ok: true,
    profile: profile.name,
    enabled: on,
    roots,
    backup: path.basename(backup),
    note: on
      ? '已写入 hmr.root；重启一次 DSH 后，host/ 改动会由宿主热刷新（各版本支持程度不同，失败时仍回退为重启）'
      : '已从 hmr.root 移除；之后 host/ 改动需要重启 DSH',
  }
}