/**
 * pdsh_find：离线查找文件、目录和文件中的内容。
 *
 * 性能设计（2026-12-18 修）：
 *   - 目录用 fs.opendir 流式迭代，不 readdir 整数组、不 sort——大目录不物化路径数组；
 *   - 内容用 createReadStream + readline 逐行匹配，边读累计字节、超上限即停，
 *     不整文件 readFile、不 split 出全部行——大文件不等内存；
 *   - 不额外 fs.stat：Dirent 已区分文件/目录，size 由流式字节计数兜底。
 * 对条数与深度设上限，跳过依赖与产物目录。与 pdsh_code_map 的区别：
 * map 给「代码文件的符号地图」，find 给「按名或按内容找具体路径」。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'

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

function nameMatch(name, matcher) {
  if (!matcher) return true
  return matcher.test(name)
}

/**
 * 流式逐行匹配文件内容：命中带行号，单文件读完或超 maxBytes 即止。
 * 用 readline 而非整文件读入，避免大文件把内容物化进内存。
 */
async function findLines(file, maxBytes, matcher) {
  const hits = []
  let bytes = 0
  let lineNo = 0
  let stream
  try {
    stream = fs.createReadStream(file, { encoding: 'utf8' })
  } catch {
    return hits
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      lineNo += 1
      bytes += Buffer.byteLength(line, 'utf8') + 1
      if (bytes > maxBytes) break
      if (matcher.test(line)) {
        hits.push({ line: lineNo, text: line.slice(0, 200) })
        if (hits.length >= 1000) break // 单文件命中上限，防止病态文件刷屏
      }
    }
  } catch {
    // 读失败（权限/二进制等）就当这个文件没命中，不让整体失败。
  } finally {
    rl.close()
    stream.destroy()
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

  const push = (item) => {
    results.push(item)
    if (results.length >= maxResults) truncated = true
  }

  async function walk(dir, depth) {
    if (truncated || depth > maxDepth) return
    let dirHandle
    try {
      dirHandle = await fsp.opendir(dir)
    } catch {
      return
    }
    try {
      for await (const entry of dirHandle) {
        if (truncated) break
        if (!includeHidden && (entry.name.startsWith('.') || isSkipDir(entry.name))) continue
        const full = path.join(dir, entry.name)
        const rel = path.relative(root, full).split(path.sep).join('/')
        const isDir = entry.isDirectory()
        const isFile = entry.isFile()
        if (!isDir && !isFile) continue

        if (isDir) {
          if (namePattern && type !== 'file' && nameMatch(entry.name, nameMatcher)) {
            push({ path: rel, type: 'dir' })
            if (truncated) break
          }
          await walk(full, depth + 1)
          continue
        }

        if (namePattern && type !== 'dir' && nameMatch(entry.name, nameMatcher)) {
          push({ path: rel, type: 'file' })
          if (truncated) break
        }
        if (contentMatcher) {
          const hits = await findLines(full, maxFileBytes, contentMatcher)
          if (hits.length) {
            push({ path: rel, type: 'file', content: hits })
            if (truncated) break
          }
        }
        scanned += 1
      }
    } finally {
      await dirHandle.close().catch(() => {})
    }
  }

  await walk(root, 0)
  return { ok: true, results, count: results.length, truncated, scannedFiles: scanned }
}
