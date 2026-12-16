/**
 * 备份与恢复：把「记忆 + 任务数据 + 可选插件本体」打成**一个** tar.gz 包。
 *
 * 为什么是包而不是 JSON：插件本体是代码与资源，塞不进 JSON 索引；用户要的是能整包
 * 带走的完整备份，所以统一成 `pdsh-pack/2`：
 *
 *   manifest.json            —— 时间、计数、插件清单（人可读）
 *   pdsh/...                 —— .pdsh 的文本快照（记忆节点、任务、会议、工单、配置）
 *   plugins/<profile>/<name> —— 勾选的插件本体（可选，整目录）
 *
 * 旧版 `pdsh-backup/1`（单个 .json.gz）仍然能读、能恢复，只是不再新生成。
 * 恢复默认只出报告，apply 前自动再存一份 pre-restore 包；插件只解到暂存目录，
 * 绝不直接覆盖 node_modules。
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { promisify } from 'node:util'

import { dshHome, globalDir, isGlobalScope, nowIso, pdshDir, readJson, run, writeJson } from './core.js'

const gunzip = promisify(zlib.gunzip)

export const PACK_FORMAT = 'pdsh-pack/2'
export const LEGACY_FORMAT = 'pdsh-backup/1'
export const BACKUP_DIR = 'backups'
export const DEFAULT_BACKUP_SETTING = '.pdsh/' + BACKUP_DIR
/** 不进包的子目录：备份自己，以及随手可再取的缓存。 */
const SKIP_DIRS = new Set([BACKUP_DIR, 'downloads', 'pages'])
const TEXT_EXT = new Set(['md', 'json', 'jsonl', 'yml', 'yaml', 'txt', 'csv'])
const MAX_FILE_BYTES = 4 * 1024 * 1024

/** tar 缺失时备份/恢复统一给这句（Windows 10+ 自带 bsdtar，更老系统确实没有）。 */
export const TAR_MISSING_REASON = 'tar 不可用（Windows 10+ 自带 bsdtar，更老系统需安装）'

// 探测结果模块级缓存：tar 不会中途出现/消失，每次备份都 spawn 一次 `tar --version` 不值。
let tarProbe = null

/**
 * 探测 tar 是否可用（runImpl 可注入假 run，便于在 Linux 上覆盖 win32 缺失路径）。
 * 缓存结果；测试用完调 resetTarProbe 清缓存。
 */
export async function probeTar({ run: runImpl = run } = {}) {
  if (tarProbe) return tarProbe
  let ok = false
  try {
    const result = await runImpl('tar', ['--version'])
    ok = Boolean(result?.ok)
  } catch {
    ok = false
  }
  tarProbe = ok ? { ok: true } : { ok: false, reason: TAR_MISSING_REASON }
  return tarProbe
}

/** 清掉 tar 探测缓存（只给测试与「装完 tar 后重试」用）。 */
export function resetTarProbe() {
  tarProbe = null
}

export function resolveBackupDir(root, setting) {
  const explicit = String(setting ?? '').trim()
  // 全局作用域没有「项目根」可拼：默认落到 ~/.dsh/powerdsh/backups。
  const raw = explicit || (isGlobalScope(root) ? 'backups' : DEFAULT_BACKUP_SETTING)
  if (path.isAbsolute(raw)) return path.normalize(raw)
  return path.resolve(isGlobalScope(root) ? globalDir() : root, raw)
}

export const backupDir = (root, setting) => resolveBackupDir(root, setting)

/** 相对文件名先按备份目录解析，找不到再按项目根——两种写法都有人用。 */
export async function resolveBackupFile(root, file, setting) {
  const raw = String(file ?? '').trim()
  if (!raw) return raw
  if (path.isAbsolute(raw)) return raw
  const dir = resolveBackupDir(root, setting)
  const inDir = path.join(dir, raw)
  const exists = await fs.stat(inDir).then(() => true, () => false)
  return exists ? inDir : path.resolve(root, raw)
}

/** 报告里的路径统一用正斜杠。 */
const posix = (value) => String(value).split(path.sep).join('/')

async function walk(dir, rel = '', out = [], skipAbs = null) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const childRel = rel ? rel + '/' + entry.name : entry.name
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!rel && SKIP_DIRS.has(entry.name)) continue
      if (skipAbs && path.resolve(abs) === skipAbs) continue
      await walk(abs, childRel, out, skipAbs)
    } else if (entry.isFile()) {
      out.push({ abs, rel: childRel })
    }
  }
  return out
}

/** 插件清单：只记 profile 里声明了什么（不代表拷了本体）。 */
export async function pluginInventory() {
  const dir = path.join(dshHome(), 'profiles')
  const profiles = []
  for (const name of await fs.readdir(dir).catch(() => [])) {
    const pkg = await readJson(path.join(dir, name, 'package.json'), null)
    if (!pkg) continue
    profiles.push({
      profile: name,
      dependencies: pkg.dependencies ?? {},
      bundles: pkg.dsh?.profile?.bundles ?? pkg.dsh?.bundles ?? [],
    })
  }
  profiles.sort((a, b) => a.profile.localeCompare(b.profile))
  return profiles
}

/** 已装插件的目录（只到 profile 的 dependencies，不递归它们的依赖）。 */
export async function pluginRoots({ names = null } = {}) {
  const base = path.join(dshHome(), 'profiles')
  const out = []
  for (const profile of await fs.readdir(base).catch(() => [])) {
    const profileDir = path.join(base, profile)
    const pkg = await readJson(path.join(profileDir, 'package.json'), null)
    if (!pkg) continue
    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      const dir = path.join(profileDir, 'node_modules', ...String(name).split('/'))
      const stat = await fs.stat(dir).catch(() => null)
      if (!stat || !stat.isDirectory()) continue
      out.push({ profile, name: String(name), version: String(version), dir, profileDir })
    }
  }
  out.sort((a, b) => a.profile.localeCompare(b.profile) || a.name.localeCompare(b.name))
  if (Array.isArray(names) && names.length) {
    const wanted = new Set(names.map((item) => String(item).trim()).filter(Boolean))
    return out.filter((item) => wanted.has(item.name) || wanted.has(item.profile + ':' + item.name))
  }
  return out
}

const pickPlugin = (item) => ({ profile: item.profile, name: item.name, version: item.version })

/** .pdsh 的文本快照；非文本/超大/备份目录自身跳过。 */
async function collectFiles(root, { skipDir = null } = {}) {
  const base = pdshDir(root)
  const files = []
  const skipped = []
  const skipAbs = skipDir ? path.resolve(skipDir) : null
  for (const item of await walk(base, '', [], skipAbs)) {
    const ext = item.rel.split('.').pop()?.toLowerCase() ?? ''
    const stat = await fs.stat(item.abs).catch(() => null)
    if (!stat) continue
    if (!TEXT_EXT.has(ext)) {
      skipped.push({ path: item.rel, reason: 'not-text' })
      continue
    }
    if (stat.size > MAX_FILE_BYTES) {
      skipped.push({ path: item.rel, reason: 'too-large' })
      continue
    }
    files.push({ path: item.rel, text: await fs.readFile(item.abs, 'utf8') })
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { files, skipped }
}

/** 造一个唯一的包文件名，避免同一秒内覆盖。 */
async function uniqueFile(dir, base, ext) {
  let file = path.join(dir, base + ext)
  for (let suffix = 1; ; suffix += 1) {
    const exists = await fs.stat(file).then(() => true, () => false)
    if (!exists) return file
    file = path.join(dir, base + '-' + suffix + ext)
  }
}

async function copyTree(from, to) {
  await fs.mkdir(to, { recursive: true })
  await fs.cp(from, to, { recursive: true, force: true })
}

/**
 * 打一个完整的包。
 *
 * @param {string} root 项目根
 * @param {{includePlugins?: boolean, includePluginCode?: boolean, pluginNames?: string[]|null, dir?: string|null, note?: string}} options
 */
export async function createBackup(root, { includePlugins = false, includePluginCode = false, pluginNames = null, dir = null, note = '' } = {}) {
  const tar = await probeTar()
  if (!tar.ok) return { ok: false, reason: tar.reason }
  const createdAt = nowIso()
  const target = resolveBackupDir(root, dir)
  await fs.mkdir(target, { recursive: true })
  const { files, skipped } = await collectFiles(root, { skipDir: target })
  const pluginRootsList = includePluginCode ? await pluginRoots({ names: pluginNames }) : []
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-pack-'))
  try {
    for (const item of files) {
      const file = path.join(staging, 'pdsh', item.path)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, item.text, 'utf8')
    }
    for (const plugin of pluginRootsList) {
      await copyTree(plugin.dir, path.join(staging, 'plugins', plugin.profile, ...plugin.name.split('/')))
    }
    const manifest = {
      format: PACK_FORMAT,
      createdAt,
      root,
      note: String(note ?? ''),
      counts: {
        files: files.length,
        nodes: files.filter((file) => file.path.startsWith('nodes/') && file.path.endsWith('.md')).length,
        tasks: files.filter((file) => file.path.startsWith('tasks/')).length,
        meetings: files.filter((file) => file.path.startsWith('meetings/')).length,
        tickets: files.filter((file) => file.path.startsWith('tickets/')).length,
      },
      plugins: includePlugins || includePluginCode ? await pluginInventory() : null,
      pluginCode: pluginRootsList.map(pickPlugin),
      skipped,
    }
    await writeJson(path.join(staging, 'manifest.json'), manifest)
    const stamp = createdAt.replace(/[:.]/g, '-')
    const file = await uniqueFile(target, 'pdsh-pack-' + stamp, '.tar.gz')
    const result = await run('tar', ['-czf', file, '-C', staging, '.'])
    if (!result.ok) return { ok: false, reason: 'tar failed: ' + result.stderr.slice(0, 200) }
    const stat = await fs.stat(file)
    return {
      ok: true,
      file,
      relative: posix(path.relative(root, file)),
      dir: target,
      bytes: stat.size,
      createdAt,
      counts: manifest.counts,
      skipped: skipped.length,
      plugins: manifest.plugins ? manifest.plugins.length : 0,
      pluginCode: manifest.pluginCode,
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

/** 读清单。新版走包里的 manifest.json，旧版走 gzip JSON。 */
export async function readManifest(file) {
  const raw = await fs.readFile(file).catch(() => null)
  if (!raw) throw new Error('backup file not found: ' + file)
  if (String(file).endsWith('.json.gz')) {
    const json = JSON.parse(String(await gunzip(raw)))
    if (json?.format !== LEGACY_FORMAT) throw new Error('not a powerdsh backup: ' + String(json?.format ?? 'unknown'))
    return { ...json, legacy: true }
  }
  // GNU tar（Linux）打包 `.` 时条目带 `./` 前缀；bsdtar（Windows/macOS）没有。两种都认。
  let listed = await run('tar', ['-xOzf', file, 'manifest.json'])
  if (!listed.ok) listed = await run('tar', ['-xOzf', file, './manifest.json'])
  if (!listed.ok) throw new Error('cannot read pack manifest: ' + listed.stderr.slice(0, 200))
  const json = JSON.parse(String(listed.stdout))
  if (json?.format !== PACK_FORMAT) throw new Error('not a powerdsh pack: ' + String(json?.format ?? 'unknown'))
  return json
}

export async function listBackups(root, setting) {
  const dir = resolveBackupDir(root, setting)
  const out = []
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.startsWith('pdsh-') || !/.(tar|json).gz$/.test(name)) continue
    const file = path.join(dir, name)
    const stat = await fs.stat(file).catch(() => null)
    if (!stat) continue
    try {
      const manifest = await readManifest(file)
      out.push({
        file,
        relative: posix(path.relative(root, file)),
        bytes: stat.size,
        createdAt: manifest.createdAt,
        counts: manifest.counts,
        note: manifest.note,
        format: manifest.format,
        plugins: manifest.plugins?.length ?? 0,
        pluginCode: (manifest.pluginCode ?? []).length,
      })
    } catch {
      out.push({ file, relative: posix(path.relative(root, file)), bytes: stat.size, broken: true })
    }
  }
  out.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
  return out
}

/** 解整包到临时目录，用完由调用方删。 */
async function unpack(file) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-unpack-'))
  const result = await run('tar', ['-xzf', file, '-C', work])
  if (!result.ok) {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {})
    throw new Error('tar extract failed: ' + result.stderr.slice(0, 200))
  }
  return work
}

/** 恢复报告（dry-run 与实际执行共用同一套判定）。 */
export async function restoreReport(root, file, { mode = 'merge' } = {}) {
  const manifest = await readManifest(file)
  const base = pdshDir(root)
  const write = []
  let incoming = new Set()
  let work = null
  try {
    if (manifest.legacy) {
      incoming = new Set((manifest.files ?? []).map((item) => item.path))
      for (const item of manifest.files ?? []) {
        const current = await fs.readFile(path.join(base, item.path), 'utf8').catch(() => null)
        if (current !== item.text) write.push({ path: item.path, status: current === null ? 'new' : 'overwrite' })
      }
    } else {
      work = await unpack(file)
      const from = path.join(work, 'pdsh')
      for (const item of await walk(from)) {
        incoming.add(item.rel)
        const current = await fs.readFile(path.join(base, item.rel), 'utf8').catch(() => null)
        if (current !== null && current === (await fs.readFile(item.abs, 'utf8'))) continue
        write.push({ path: item.rel, status: current === null ? 'new' : 'overwrite' })
      }
    }
  } finally {
    if (work) await fs.rm(work, { recursive: true, force: true }).catch(() => {})
  }
  const remove = []
  if (mode === 'replace') {
    for (const item of await walk(base)) {
      if (incoming.has(item.rel)) continue
      remove.push(item.rel)
    }
  }
  const installed = (await pluginInventory()).flatMap((profile) =>
    Object.entries(profile.dependencies ?? {}).map(([name, version]) => ({ profile: profile.profile, name, version: String(version) })),
  )
  const commands = (manifest.pluginCode ?? [])
    .filter((item) => !installed.some((have) => have.profile === item.profile && have.name === item.name))
    .map((item) => 'dsh plugin --profile ' + item.profile + ' add ' + item.name + '@' + item.version)
  const extra = installed.filter((have) => !(manifest.pluginCode ?? []).some((item) => item.profile === have.profile && item.name === have.name))
  return {
    ok: true,
    mode,
    format: manifest.format,
    from: posix(path.relative(root, file)),
    createdAt: manifest.createdAt,
    counts: manifest.counts,
    pluginCode: manifest.pluginCode ?? [],
    wouldWrite: write,
    wouldDelete: remove,
    writeCount: write.length,
    deleteCount: remove.length,
    plugins: { commands, extra: extra.map((item) => item.profile + ':' + item.name) },
  }
}

/** 真的恢复：先自动存一份 pre-restore，再按报告写/删。 */
export async function restoreBackup(root, file, { mode = 'merge' } = {}) {
  const tar = await probeTar()
  if (!tar.ok) return { ok: false, reason: tar.reason }
  const manifest = await readManifest(file)
  const report = await restoreReport(root, file, { mode })
  const safety = await createBackup(root, { note: 'pre-restore ' + report.createdAt })
  const base = pdshDir(root)
  let restored = 0
  if (manifest.legacy) {
    for (const item of manifest.files ?? []) {
      const target = path.join(base, item.path)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, item.text, 'utf8')
      restored += 1
    }
  } else {
    const work = await unpack(file)
    try {
      const from = path.join(work, 'pdsh')
      for (const item of await walk(from)) {
        const target = path.join(base, item.rel)
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.copyFile(item.abs, target)
        restored += 1
      }
    } finally {
      await fs.rm(work, { recursive: true, force: true }).catch(() => {})
    }
  }
  let removed = 0
  for (const rel of report.wouldDelete) {
    await fs.rm(path.join(base, rel), { force: true })
    removed += 1
  }
  return { ok: true, restored, removed, safety: safety.relative, plugins: report.plugins, pluginCode: report.pluginCode, createdAt: report.createdAt }
}

/**
 * 找「孤儿」：旧版分体备份留下的插件附属包、tar 的清单残留，以及读不出来的坏包。
 * 新格式是单包，这些东西已经没有任何恢复价值，只占地方。
 */
export async function listOrphans(root, setting) {
  const dir = resolveBackupDir(root, setting)
  const out = []
  for (const name of await fs.readdir(dir).catch(() => [])) {
    const file = path.join(dir, name)
    const stat = await fs.stat(file).catch(() => null)
    if (!stat || !stat.isFile()) continue
    if (/^pdsh-plugins-.*\.tar\.gz$/.test(name) || /^pdsh-plugins-.*\.list$/.test(name)) {
      out.push({ file, relative: posix(path.relative(root, file)), bytes: stat.size, reason: 'legacy-sidecar' })
      continue
    }
    if (!/^pdsh-.*\.gz$/.test(name)) continue
    try {
      await readManifest(file)
    } catch {
      out.push({ file, relative: posix(path.relative(root, file)), bytes: stat.size, reason: 'unreadable' })
    }
  }
  out.sort((a, b) => b.bytes - a.bytes)
  return out
}

/** 清理孤儿：默认只报告，apply=true 才删。 */
export async function pruneBackups(root, { setting, apply = false } = {}) {
  const orphans = await listOrphans(root, setting)
  const bytes = orphans.reduce((sum, item) => sum + item.bytes, 0)
  if (!apply || !orphans.length) return { ok: true, applied: false, orphans, bytes, removed: 0 }
  let removed = 0
  for (const item of orphans) {
    await fs.rm(item.file, { force: true })
    removed += 1
  }
  return { ok: true, applied: true, orphans, bytes, removed: removed }
}

/** 只解插件本体到暂存目录（绝不直接写 node_modules）。 */
export async function extractPlugins(root, file, { apply = false } = {}) {
  const manifest = await readManifest(file)
  const plugins = manifest.pluginCode ?? []
  const target = path.join(pdshDir(root), 'restore', 'plugins-' + nowIso().replace(/[:.]/g, '-'))
  if (!plugins.length) return { ok: false, reason: 'this pack contains no plugin code', target: posix(path.relative(root, target)), applied: false }
  // 同上：GNU tar 存的是 `./plugins`，bsdtar 存的是 `plugins`。
  let members = []
  const names = ['plugins', './plugins']
  let listed = null
  for (const name of names) {
    listed = await run('tar', ['-tzf', file, name])
    if (listed.ok) {
      members = String(listed.stdout).split('\n').filter(Boolean)
      break
    }
  }
  const report = { ok: true, file: posix(path.relative(root, file)), plugins: plugins.map((item) => item.profile + ':' + item.name), members: members.length, sample: members.slice(0, 10), target: posix(path.relative(root, target)), applied: false }
  if (!apply) return report
  await fs.mkdir(target, { recursive: true })
  let result = null
  for (const name of names) {
    result = await run('tar', ['-xzf', file, '-C', target, name])
    if (result.ok) break
  }
  if (!result.ok) return { ok: false, reason: 'tar extract failed: ' + result.stderr.slice(0, 200) }
  return { ...report, applied: true }
}
