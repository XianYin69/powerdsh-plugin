/**
 * 记忆漂移检测：节点正文里写下的「路径」与「npm 脚本」现在还在不在。
 *
 * 为什么要有这一层：记忆节点是 prose，里面的 host/xxx.js:123、npm run accept 会随
 * 代码演进过期，但检索仍然把它们当权威返回。这里只做一件事——把失效的引用量出来，
 * 并（仅在被要求时）给节点打 stale 标记，让检索把它们排到后面。
 *
 * 全部离线：读包清单、stat 文件、写一个 frontmatter 字段。不联网、不调模型。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { git, nodesDir, nowIso, readJson } from './core.js'
import { buildIndex, parseNodeFile } from './memory.js'

/** 只认这些扩展名的路径引用，避免把版本号、域名当文件。 */
const EXT_SET = new Set('mjs cjs js tsx ts jsx json yaml yml md css html py sh ps1 sql svg'.split(' '))
const PATH_RE = /([\w.@-]+(?:\/[\w.@-]+)+\.[a-z0-9]{1,6})/g
const SCRIPT_RE = /npm run ([\w:.-]+)/g

/** 从正文里抽出所有引用：相对路径与 npm 脚本名（去重、保序）。 */
export function extractRefs(body) {
  const text = String(body ?? '')
  const paths = []
  const scripts = []
  for (const match of text.matchAll(PATH_RE)) {
    const rel = match[1].replace(/^\.\//, '')
    if (!rel || rel.startsWith('~/') || rel.includes('node_modules')) continue
    // 扩展名白名单：正则宽一点才能接住中文正文，噪音靠这一行挡掉。
    if (!EXT_SET.has(rel.slice(rel.lastIndexOf('.') + 1).toLowerCase())) continue
    // URL 尾巴（...//example.com/a.js）与绝对路径不计入仓库相对引用。
    const before = text.slice(Math.max(0, (match.index ?? 0) - 2), match.index ?? 0)
    if (before.endsWith('//') || before.endsWith(':') || /[A-Za-z0-9_]$/.test(before)) continue
    if (!paths.includes(rel)) paths.push(rel)
  }
  for (const match of text.matchAll(SCRIPT_RE)) {
    const name = match[1]
    if (name && !scripts.includes(name)) scripts.push(name)
  }
  return { paths, scripts }
}

/** 占位符不算引用：记忆里常见的 host/xxx.js、T-N.md、<file> 是模板，不是真相。 */
const PLACEHOLDER_RE = /(^|\/)(xxx+|foo|bar|T-N|\.\.\.|\{|<)/i

export function isPlaceholder(rel) {
  return PLACEHOLDER_RE.test(String(rel ?? ''))
}

/**
 * 逐个核对：路径必须落在项目内、父目录存在、文件存在；脚本必须挂在 package.json 的 scripts 上。
 * 父目录都不存在的按「不是本仓库的引用」跳过——跨项目示例不该被判成漂移。
 */
export async function checkRefs(root, refs) {
  const base = path.resolve(root)
  const missingPaths = []
  const skippedPaths = []
  for (const rel of refs.paths) {
    if (isPlaceholder(rel)) {
      skippedPaths.push(rel)
      continue
    }
    const abs = path.resolve(base, rel)
    if (abs !== base && !abs.startsWith(base + path.sep)) continue
    const parent = await fs.stat(path.dirname(abs)).catch(() => null)
    if (!parent) {
      skippedPaths.push(rel)
      continue
    }
    const stat = await fs.stat(abs).catch(() => null)
    if (!stat) missingPaths.push(rel)
  }
  // 判别力提示：git 历史里存在过 = 真漂移；从没出现过 = 多半是别的项目的示例路径。
  const detail = []
  for (const rel of missingPaths) {
    const log = await git(base, 'log', '--all', '--oneline', '--', rel).catch(() => null)
    detail.push({ ref: rel, everCommitted: Boolean(log && log.ok && String(log.stdout).trim()) })
  }
  const pkg = await readJson(path.join(base, 'package.json'), null)
  const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {}
  const missingScripts = refs.scripts.filter((name) => !(name in scripts))
  return { missingPaths, missingDetail: detail, skippedPaths, missingScripts, checkedPaths: refs.paths.length - skippedPaths.length, checkedScripts: refs.scripts.length }
}

/**
 * 扫所有节点。drifted = 至少一条引用失效。
 * 只读；不写任何文件。
 */
export async function scanDrift(root, { limit = 500, ids = null } = {}) {
  const dir = nodesDir(root)
  const names = (await fs.readdir(dir).catch(() => []))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .slice(0, Math.max(1, limit))
  const nodes = []
  let checkedPaths = 0
  let checkedScripts = 0
  let skippedPaths = 0
  for (const name of names) {
    const id = name.replace(/\.md$/, '')
    if (Array.isArray(ids) && ids.length && !ids.includes(id)) continue
    const text = await fs.readFile(path.join(dir, name), 'utf8')
    const { meta, body } = parseNodeFile(text)
    const refs = extractRefs(body)
    const result = await checkRefs(root, refs)
    checkedPaths += result.checkedPaths
    checkedScripts += result.checkedScripts
    skippedPaths += result.skippedPaths.length
    const missing = [
      ...result.missingDetail.map((item) => ({ kind: 'path', ref: item.ref, everCommitted: item.everCommitted })),
      ...result.missingScripts.map((name) => ({ kind: 'script', ref: 'npm run ' + name })),
    ]
    nodes.push({
      id,
      title: meta.title ?? id,
      checked: result.checkedPaths + result.checkedScripts,
      missing,
      drifted: missing.length > 0,
      stale: Boolean(String(meta.stale ?? '').trim()),
    })
  }
  const drifted = nodes.filter((node) => node.drifted)
  return {
    ok: true,
    root,
    scanned: nodes.length,
    drifted: drifted.length,
    alreadyMarked: drifted.filter((node) => node.stale).length,
    checkedPaths,
    checkedScripts,
    skippedPaths,
    nodes: drifted,
  }
}

/** 给节点打/清 stale 标记：只动 frontmatter 两行，正文一个字节不改。 */
export function withStaleFlag(text, { stale, reasons = [] }) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''))
  if (!match) return text
  const kept = match[1].split(/\r?\n/).filter((line) => !/^\s*(stale|staleChecked|staleReason)\s*:/.test(line))
  if (stale) {
    kept.push('stale: true')
    kept.push('staleChecked: ' + nowIso())
    const short = reasons.slice(0, 3).map((item) => item.ref).join(' | ')
    if (short) kept.push('staleReason: ' + short.replace(/\r?\n/g, ' ').slice(0, 200))
  }
  return ['---', ...kept, '---', match[2]].join('\n')
}

/** 标记 + 重建索引（索引里带了 stale，检索才能降权）。返回被标了几条。 */
export async function markDrift(root, nodes, { apply = false } = {}) {
  const targets = (nodes ?? []).filter((node) => node.drifted)
  if (!apply || !targets.length) return { marked: 0, applied: false, ids: targets.map((node) => node.id) }
  const dir = nodesDir(root)
  let marked = 0
  for (const node of targets) {
    if (node.stale) continue
    const file = path.join(dir, node.id + '.md')
    const text = await fs.readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    await fs.writeFile(file, withStaleFlag(text, { stale: true, reasons: node.missing }), 'utf8')
    marked += 1
  }
  if (marked) await buildIndex(root, { force: true })
  return { marked, applied: true, ids: targets.map((node) => node.id) }
}

/** 一句话结论，给工具输出用。 */
export function describeDrift(report) {
  if (!report || !report.scanned) return '没有记忆节点可查。'
  if (!report.drifted) return report.scanned + ' 个节点、' + (report.checkedPaths + report.checkedScripts) + ' 条引用，全部还在。'
  return report.scanned + ' 个节点里 ' + report.drifted + ' 个含失效引用（' + report.alreadyMarked + ' 个已标 stale）。'
}
