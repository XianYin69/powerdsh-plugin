/**
 * 备份与恢复：把 .pdsh 里的记忆与任务数据打成一个 gzip 的 JSON，恢复前先出报告。
 *
 * 口径（故意的）：
 *   - 备份是「文本快照」：.pdsh 下除 backups/downloads/pages 之外的文件原样收进去，
 *     索引这类可重建的东西也在，但恢复后仍会重建一次。
 *   - 恢复默认只出报告（dry-run），apply 之前自动再存一份 pre-restore 备份。
 *   - 插件清单只记录、不替你装：恢复时给出一条条 `dsh plugin add` 命令，你自己决定执行。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { promisify } from 'node:util'

import { dshHome, nowIso, pdshDir, readJson, writeJson } from './core.js'

const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

export const BACKUP_FORMAT = 'pdsh-backup/1'
export const BACKUP_DIR = 'backups'
/** 不进备份的子目录：备份自己，以及随手可再取的缓存。 */
const SKIP_DIRS = new Set([BACKUP_DIR, 'downloads', 'pages'])
const TEXT_EXT = new Set(['md', 'json', 'jsonl', 'yml', 'yaml', 'txt', 'csv'])
/** 单文件上限：超过就跳过并记一条，不让备份变成塞仓库的二进制。 */
const MAX_FILE_BYTES = 4 * 1024 * 1024

export const backupDir = (root) => path.join(pdshDir(root), BACKUP_DIR)

/** 递归取相对 .pdsh 的文件列表。 */
async function walk(dir, rel = '', out = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const childRel = rel ? rel + '/' + entry.name : entry.name
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!rel && SKIP_DIRS.has(entry.name)) continue
      await walk(abs, childRel, out)
    } else if (entry.isFile()) {
      out.push({ abs, rel: childRel })
    }
  }
  return out
}

/** 插件清单：只记 profile 里声明了什么，不复制插件本体。 */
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

/** 收集 .pdsh 文本文件；非文本、超大、以及 SKIP_DIRS 的都记进 skipped。 */
export async function collectFiles(root) {
  const base = pdshDir(root)
  const files = []
  const skipped = []
  for (const item of await walk(base)) {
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

/** 写一份备份，返回文件路径与统计。 */
export async function createBackup(root, { includePlugins = false, note = '' } = {}) {
  const createdAt = nowIso()
  const { files, skipped } = await collectFiles(root)
  const payload = {
    format: BACKUP_FORMAT,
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
    plugins: includePlugins ? await pluginInventory() : null,
    skipped,
    files,
  }
  const dir = backupDir(root)
  await fs.mkdir(dir, { recursive: true })
  // 名字必须唯一：恢复前的安全备份常在同一秒内创建，撞名会把刚读的那份覆盖掉。
  const stamp = createdAt.replace(/[:.]/g, '-')
  let file = path.join(dir, 'pdsh-backup-' + stamp + '.json.gz')
  for (let suffix = 1; ; suffix += 1) {
    const exists = await fs.stat(file).then(() => true, () => false)
    if (!exists) break
    file = path.join(dir, 'pdsh-backup-' + stamp + '-' + suffix + '.json.gz')
  }
  const packed = await gzip(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 })
  await fs.writeFile(file, packed)
  return { ok: true, file, relative: posix(path.relative(root, file)), bytes: packed.length, createdAt, counts: payload.counts, skipped: skipped.length, plugins: payload.plugins ? payload.plugins.length : 0 }
}

export async function readBackup(file) {
  const raw = await fs.readFile(file).catch(() => null)
  if (!raw) throw new Error('backup file not found: ' + file)
  const json = JSON.parse(String(await gunzip(raw)))
  if (json?.format !== BACKUP_FORMAT) throw new Error('not a powerdsh backup: ' + String(json?.format ?? 'unknown'))
  return json
}

export async function listBackups(root) {
  const dir = backupDir(root)
  const out = []
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.endsWith('.json.gz')) continue
    const file = path.join(dir, name)
    const stat = await fs.stat(file).catch(() => null)
    if (!stat) continue
    let meta = {}
    try {
      const payload = await readBackup(file)
      meta = { createdAt: payload.createdAt, counts: payload.counts, note: payload.note, plugins: payload.plugins?.length ?? 0 }
    } catch {
      meta = { broken: true }
    }
    out.push({ file, relative: posix(path.relative(root, file)), bytes: stat.size, ...meta })
  }
  out.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
  return out
}

/** 只在 .pdsh 里动手：拒绝 ../、绝对路径与跳出项目根的目标。 */
function safeTarget(root, rel) {
  if (!rel || rel.includes('\0')) return null
  const parts = String(rel).split('/').filter(Boolean)
  if (parts[0] !== '.pdsh') return null
  if (parts.some((part) => part === '..' || part === '.')) return null
  return path.join(root, ...parts)
}

/** 报告里的路径统一用正斜杠：这行的机器都会被它喂给正则。 */
const posix = (value) => String(value).split(path.sep).join('/')

/** 恢复报告（dry-run 与实际执行共用同一套判定）。 */
export async function restoreReport(root, file, { mode = 'merge' } = {}) {
  const payload = await readBackup(file)
  const base = pdshDir(root)
  const write = []
  for (const item of payload.files ?? []) {
    const target = safeTarget(root, '.pdsh/' + item.path)
    if (!target) continue
    const current = await fs.readFile(target, 'utf8').catch(() => null)
    if (current === item.text) continue
    write.push({ path: item.path, status: current === null ? 'new' : 'overwrite' })
  }
  const incoming = new Set((payload.files ?? []).map((item) => item.path))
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
  const backed = (payload.plugins ?? []).flatMap((profile) =>
    Object.entries(profile.dependencies ?? {}).map(([name, version]) => ({ profile: profile.profile, name, version: String(version) })),
  )
  const commands = backed
    .filter((item) => !installed.some((have) => have.profile === item.profile && have.name === item.name))
    .map((item) => 'dsh plugin --profile ' + item.profile + ' add ' + item.name + '@' + item.version)
  const extra = installed.filter((have) => !backed.some((item) => item.profile === have.profile && item.name === have.name))
  return {
    ok: true,
    mode,
    from: posix(path.relative(root, file)),
    createdAt: payload.createdAt,
    counts: payload.counts,
    wouldWrite: write,
    wouldDelete: remove,
    writeCount: write.length,
    deleteCount: remove.length,
    plugins: { commands, extra: extra.map((item) => item.profile + ':' + item.name) },
  }
}

/** 真的恢复：先自动存一份 pre-restore，再按报告写/删。 */
export async function restoreBackup(root, file, { mode = 'merge' } = {}) {
  const report = await restoreReport(root, file, { mode })
  const safety = await createBackup(root, { includePlugins: true, note: 'pre-restore ' + report.createdAt })
  const payload = await readBackup(file)
  let written = 0
  for (const item of payload.files ?? []) {
    const target = safeTarget(root, '.pdsh/' + item.path)
    if (!target) continue
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, item.text, 'utf8')
    written += 1
  }
  let removed = 0
  for (const rel of report.wouldDelete) {
    await fs.rm(path.join(pdshDir(root), rel), { force: true })
    removed += 1
  }
  return { ok: true, restored: written, removed, safety: safety.relative, plugins: report.plugins, createdAt: report.createdAt }
}
