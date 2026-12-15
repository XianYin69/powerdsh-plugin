/**
 * 本地热刷新开关。
 *
 * 开关的实际位置只有一个：profile 的 `cordis.patch.yml` 里 `hmr` 条目的
 * `config.root`。base 组合包给的是 `root: []`（只保留显式配置监听），要监听
 * 源码必须在这里加目录。
 *
 * 曾经的写法把 `/…/plugin` 写进 profile `package.json` 的 `dsh.hmr.root`，
 * 而本机 DSH（0.2.2-rc.5）的实现里没有任何代码读那个键——于是「打开」看似成功，
 * `host/` 改动却一行都不会被加载，表现成「改完必须重启」。那是写错位置，不是宿主
 * 不支持。现在两边都认：写 patch，读也以 patch 为准。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { readJson, writeJson } from './core.js'

/** profile 的 loader patch 文件名（app-boot 的 PROFILE_PATCH_FILENAME）。 */
export const PROFILE_PATCH_FILE = 'cordis.patch.yml'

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

/** YAML 里写一个字符串数组（全部双引号，转义反斜杠与引号）。 */
function yamlStringArray(items) {
  return '[' + items.map((item) => '"' + String(item).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(', ') + ']'
}

/** 从 `    root: [...]` 这种内联数组里取回条目（够用即可，不实现完整 YAML）。 */
export function parseYamlStringArray(value) {
  const out = []
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^,\s\[\]]+)/g
  let match
  while ((match = re.exec(String(value ?? '')))) {
    const raw = match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : (match[2] ?? match[3] ?? '')
    if (raw) out.push(raw)
  }
  return out
}

/**
 * 读 profile patch 里的 hmr 条目（`root` 与 `disabled`）。
 *
 * 只认自己写的那种形状：顶格 `- id: hmr` 起一个块，块内 `  config:` 下 `    root:`。
 * 认不出来就返回 null 而不是猜——猜到错的目录会让宿主监听整个家目录。
 */
export function patchHmrEntry(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const start = lines.findIndex((line) => /^-\s+id:\s*['"]?hmr['"]?\s*(#.*)?$/.test(line))
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^-(\s|$)/.test(lines[i])) {
      end = i
      break
    }
  }
  const block = lines.slice(start, end)
  const roots = []
  let disabled = null
  let hasRoot = false
  for (let i = 0; i < block.length; i += 1) {
    const line = block[i]
    const dis = /^\s+disabled:\s*(true|false)\s*(#.*)?$/.exec(line)
    if (dis) disabled = dis[1] === 'true'
    const root = /^(\s+)root:\s*(.*)$/.exec(line)
    if (!root) continue
    hasRoot = true
    const inline = root[2].trim()
    if (inline && !inline.startsWith('#')) {
      roots.push(...parseYamlStringArray(inline))
      continue
    }
    // 块数组：`root:` 下面若干 `      - item`
    for (let j = i + 1; j < block.length; j += 1) {
      const item = /^(\s*)-\s+(.+?)\s*(#.*)?$/.exec(block[j])
      if (!item || item[1].length <= root[1].length) break
      roots.push(...parseYamlStringArray(item[2]))
    }
  }
  return { start, end, roots, hasRoot, disabled, block }
}

/** 把 patch 里的 hmr 条目改写成 `root: [...]`（没有就追加一条）。 */
export function withPatchHmrRoot(text, roots) {
  const src = String(text ?? '')
  const entry = patchHmrEntry(src)
  const lines = src.split(/\r?\n/)
  const desired = yamlStringArray(roots)
  if (!entry) {
    const block = ['- id: hmr', '  disabled: false', '  config:', `    root: ${desired}`]
    const body = src.replace(/\s*$/, '')
    return (body ? body + '\n' : '') + block.join('\n') + '\n'
  }
  const { start, end } = entry
  const block = lines.slice(start, end)
  // 先剥掉旧的 root 行（含块数组的续行），再按需换新值。
  const kept = []
  for (let i = 0; i < block.length; i += 1) {
    const root = /^(\s+)root:\s*(.*)$/.exec(block[i])
    if (root) {
      const indent = root[1].length
      for (let j = i + 1; j < block.length; j += 1) {
        const item = /^(\s*)-\s+/.exec(block[j])
        if (!item || item[1].length <= indent) break
        i = j
      }
      continue
    }
    kept.push(block[i])
  }
  // disabled: false —— 条目被禁用时写了 root 也不监听，这是最容易「看着成功其实没开」的地方。
  let sawDisabled = false
  for (let i = 0; i < kept.length; i += 1) {
    if (/^\s+disabled:/.test(kept[i])) {
      kept[i] = kept[i].replace(/disabled:.*$/, 'disabled: false')
      sawDisabled = true
    }
  }
  if (!sawDisabled) kept.splice(1, 0, '  disabled: false')
  const rootLine = `    root: ${desired}`
  let cfgAt = kept.findIndex((line) => /^\s+config:\s*(#.*)?$/.test(line))
  if (cfgAt < 0) {
    kept.push('  config:', rootLine)
  } else {
    kept.splice(cfgAt + 1, 0, rootLine)
  }
  return [...lines.slice(0, start), ...kept, ...lines.slice(end)].join('\n')
}

async function readPatch(profileDir) {
  return fs.readFile(path.join(profileDir, PROFILE_PATCH_FILE), 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return null
    throw error
  })
}

/** 状态：patch 里的 hmr 条目有没有在监听本插件目录。 */
export async function hmrStatus(dshHomePath, pluginDir) {
  const profile = await findProfileFor(dshHomePath, pluginDir)
  if (!profile) return { ok: false, reason: 'no profile depends on this plugin' }
  const wanted = path.resolve(pluginDir)
  const text = await readPatch(profile.dir)
  const entry = text === null ? null : patchHmrEntry(text)
  const roots = entry?.roots ?? []
  const legacy = hmrRoots(profile.pkg)
  const enabled =
    entry !== null &&
    entry.disabled !== true &&
    roots.some((item) => path.resolve(profile.dir, item).toLowerCase() === wanted.toLowerCase())
  return {
    ok: true,
    profile: profile.name,
    dir: profile.dir,
    enabled,
    roots,
    patch: path.join(profile.dir, PROFILE_PATCH_FILE),
    hasEntry: entry !== null,
    // 写在 package.json 里的旧位置：没有任何代码读它，留着只会让人以为已经开了。
    legacyRoots: legacy.length > 0 ? legacy : undefined,
    pluginDir: wanted,
  }
}

/** 打开/关闭：只改 profile 的 cordis.patch.yml 里 hmr 条目的 config.root，并保留备份。 */
export async function setHmr(dshHomePath, pluginDir, on) {
  const profile = await findProfileFor(dshHomePath, pluginDir)
  if (!profile) return { ok: false, reason: 'no profile depends on this plugin' }
  const wanted = path.resolve(pluginDir)
  const file = path.join(profile.dir, PROFILE_PATCH_FILE)
  const text = (await readPatch(profile.dir)) ?? ''
  const entry = patchHmrEntry(text)
  const current = entry?.roots ?? []
  const roots = current.filter((item) => path.resolve(profile.dir, item).toLowerCase() !== wanted.toLowerCase())
  if (on) roots.push(wanted)
  const next = withPatchHmrRoot(text, roots)
  const backup = file + '.bak-' + Date.now()
  try {
    if (text === null) await fs.writeFile(backup, '', 'utf8')
    else await fs.writeFile(backup, text, 'utf8')
    await fs.writeFile(file, next, 'utf8')
    // 清掉旧的错误位置：写在 package.json 的 dsh.hmr 不生效，只会误导下一次排查。
    if (hmrRoots(profile.pkg).length > 0) {
      const pkg = { ...(profile.pkg ?? {}) }
      const dsh = { ...(pkg.dsh ?? {}) }
      delete dsh.hmr
      pkg.dsh = dsh
      const pkgFile = path.join(profile.dir, 'package.json')
      await fs.writeFile(pkgFile + '.bak-' + Date.now(), JSON.stringify(profile.pkg ?? {}, null, 2) + '\n', 'utf8')
      await writeJson(pkgFile, pkg)
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
  return {
    ok: true,
    profile: profile.name,
    enabled: on,
    roots,
    patch: path.join(profile.dir, PROFILE_PATCH_FILE),
    backup: path.basename(backup),
    note: on
      ? '已写进 cordis.patch.yml 的 hmr 条目：profile 配置会被立刻监听并重新组合，已链接包（本插件目录）里改过的模块由 HMR 比对后替换；宿主实现不支持模块替换时仍需重启。'
      : '已从 patch 的 hmr.root 移除；之后 host/ 改动需要重启 DSH',
  }
}