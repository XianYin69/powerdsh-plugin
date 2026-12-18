/**
 * pdsh_find：离线查找文件、目录和文件中的内容。
 *
 * 全部流式遍历（fs.readdir 逐条处理，不物化路径数组），跳过依赖与产物目录，
 * 对条数与深度设上限——大仓库不会扫成一次内存爆炸。与 pdsh_code_map 的区别：
 * map 给「代码文件的符号地图」，find 给「按名或按内容找具体路径」。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.pdsh', 'dist', 'build', 'out', 'vendor', '.venv', 'venv',
  '__pycache__', '.next', '.cache', 'coverage', 'tmp', 'temp', '.idea', '.vscode',
])

const DEFAULT_MAX_RESULTS = 100
const DEFAULT_MAX_DEPTH = 8
const DEFAULT_MAX_FILE_BYTES = 512 * 1024

function isSkipDir(name) {
  return SKIP_DIRS.has(name) || name.startsWith('.')
}

/** 把用户的 pattern 编译成正则（失败则退化为纯子串匹配）。 */
function toMatcher(pattern, { literal = false } = {}) {
  const text = String(pattern ?? '')
  if (!text) return null
  if (literal) {
    const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(escaped, 'i')
  }
  try {
    return new RegExp(text, 'i')
  } catch {
    const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(escaped, 'i')
  }
}

/** 逐条匹配：name 对文件/目录名，content 对文件内容（命中带行号）。 */
function nameMatch(name, matcher) {
  if (!matcher) return true
  return matcher.test(name)
}

async function readLinesWithNumbers(file, maxBytes, matcher) {
  let text
  try {
    const stat = await fs.stat(file)
    if (stat.size > maxBytes) return []
    text = await fs.readFile(file, 'utf8')
  } catch {
    return []
  }
  const lines = text.split(/\r?\n/)
  const hits = []
  for (let i = 0; i < lines.length; i += 1) {
    if (matcher.test(lines[i])) hits.push({ line: i + 1, text: lines[i].slice(0, 200) })
  }
  return hits
}

/**
 * 查找。
 * @param {string} root 项目根
 * @param {object} opts { name, content, type: 'file'|'dir'|'all', match: 'regex'|'literal',
 *   maxResults, maxDepth, maxFileBytes, includeHidden }
 */
export async function findInRoot(root, opts = {}) {
  const namePattern = String(opts.name ?? '')
  const contentPattern = String(opts.content ?? '')
  if (!namePattern && !contentPattern) {
    return { ok: false, reason: '至少给 name 或 content 之一' }
  }
  const nameMatcher = namePattern ? toMatcher(namePattern, { literal: opts.match === 'literal' }) : null
  const contentMatcher = contentPattern ? toMatcher(contentPattern, { literal: opts.match === 'literal' }) : null
  const type = opts.type === 'file' || opts.type === 'dir' ? opts.type : 'all'
  const maxResults = Number.isFinite(Number(opts.maxResults)) ? Number(opts.maxResults) : DEFAULT_MAX_RESULTS
  const maxDepth = Number.isFinite(Number(opts.maxDepth)) ? Number(opts.maxDepth) : DEFAULT_MAX_DEPTH
  const maxFileBytes = Number.isFinite(Number(opts.maxFileBytes)) ? Number(opts.maxFileBytes) : DEFAULT_MAX_FILE_BYTES
  const includeHidden = opts.includeHidden === true

  const results = []
  let truncated = false
  let scanned = 0

  async function walk(dir, depth) {
    if (truncated || depth > maxDepth) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (truncated) return
      if (!includeHidden && (entry.name.startsWith('.') || isSkipDir(entry.name))) continue
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full).split(path.sep).join('/')
      const isDir = entry.isDirectory()
      const isFile = entry.isFile()
      if (!isDir && !isFile) continue

      if (isDir) {
        if (Boolean(namePattern) && type !== 'file' && nameMatch(entry.name, nameMatcher)) {
          results.push({ path: rel, type: 'dir' })
          if (results.length >= maxResults) { truncated = true; return }
        }
        await walk(full, depth + 1)
        continue
      }

      // 文件：先看名，再按需看内容
      const nameOk = Boolean(namePattern) && type !== 'dir' && nameMatch(entry.name, nameMatcher)
      if (nameOk) {
        results.push({ path: rel, type: 'file' })
        if (results.length >= maxResults) { truncated = true; return }
      }
      if (contentMatcher) {
        const hits = await readLinesWithNumbers(full, maxFileBytes, contentMatcher)
        if (hits.length) {
          results.push({ path: rel, type: 'file', content: hits })
          if (results.length >= maxResults) { truncated = true; return }
        }
      }
      scanned += 1
    }
  }

  await walk(root, 0)
  return { ok: true, results, count: results.length, truncated, scannedFiles: scanned }
}
