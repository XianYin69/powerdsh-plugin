/**
 * 编程省 token：仓库地图与符号切片。全部离线——只用文件系统与正则，不调模型。
 *
 * 动机：编程场景最贵的是「把整个文件灌进上下文」。除了新建文件，绝大多数改动
 * 只需要一个符号的位置与几行上下文。这里给 agent 两个更便宜的动作：
 *   - map：一次拿到全仓库的路径 + 顶层符号（带行号），第二次起只报变化的部分；
 *   - slice：按符号名或行区间取摘要，并附带「一共多少行、返回了多少」。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, estimateTokens, readJson, sha1, writeJson } from './core.js'


const SKIP_DIRS = new Set(['.git', 'node_modules', '.pdsh', 'dist', 'build', 'out', 'vendor', '.venv', 'venv', '__pycache__', '.next', '.cache', 'coverage', 'tmp', 'temp'])
const CODE_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.kt', '.c', '.h',
  '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.sh', '.bash', '.ps1', '.sql', '.json', '.yml',
  '.yaml', '.toml', '.md', '.html', '.css', '.scss',
])
const MAX_FILE_BYTES = 512 * 1024

/** 地图快照放在 DSH_HOME 里，不进项目仓库：缓存不该变成项目历史。 */
export function codeMapPath(root) {
  return path.join(dshHome(), 'powerdsh', 'code-maps', sha1(String(root)).slice(0, 16) + '.json')
}

export async function loadCodeMap(root) {
  const raw = await readJson(codeMapPath(root), null)
  if (!raw || typeof raw !== 'object' || typeof raw.files !== 'object' || !raw.files) return null
  return raw
}

export async function saveCodeMap(root, map) {
  await fs.mkdir(path.dirname(codeMapPath(root)), { recursive: true })
  await writeJson(codeMapPath(root), map)
}

/** 收集代码文件（跳过依赖与产物目录，限制深度与数量）。 */
export async function walkCode(root, { maxFiles = 400, maxDepth = 8 } = {}) {
  const files = []
  async function walk(dir, depth) {
    if (files.length >= maxFiles || depth > maxDepth) return
    let entries = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (files.length >= maxFiles) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!CODE_EXT.has(ext)) continue
      try {
        const stat = await fs.stat(full)
        if (stat.size > MAX_FILE_BYTES) continue
        files.push({ file: full, rel: path.relative(root, full).split(path.sep).join('/'), size: stat.size, mtime: stat.mtimeMs })
      } catch {
        // 读不到就跳过：地图是省 token 的工具，不该因为一个文件失败而整体失败。
      }
    }
  }
  await walk(root, 0)
  return files
}

const PATTERNS = [
  { re: /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/, kind: 'fn' },
  { re: /^(?:export\s+)?(?:default\s+)?class\s+([A-Za-z0-9_$]+)/, kind: 'class' },
  { re: /^(?:export\s+)?interface\s+([A-Za-z0-9_$]+)/, kind: 'iface' },
  { re: /^(?:export\s+)?type\s+([A-Za-z0-9_$]+)/, kind: 'type' },
  { re: /^(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/, kind: 'fn' },
  { re: /^(?:async\s+)?def\s+([A-Za-z0-9_]+)/, kind: 'fn' },
  { re: /^class\s+([A-Za-z0-9_]+)/, kind: 'class' },
]

/** 顶层符号（行首，避免把方法体也算进去）。 */
export function outlineOf(text) {
  const symbols = []
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line || /^\s/.test(line)) continue
    for (const { re, kind } of PATTERNS) {
      const match = re.exec(line)
      if (match) {
        symbols.push({ line: i + 1, kind, name: match[1] })
        break
      }
    }
  }
  return symbols
}

/** 一段紧凑的文本：每行一个符号，带行号。 */
export function renderOutline(rel, symbols) {
  return symbols.map((s) => rel + ':' + s.line + ' ' + s.kind + ' ' + s.name).join('\n')
}

/**
 * 建仓库地图。previous 为上一次的 { version, files: { rel: { size, mtime, symbols } } }；
 * 未变化的文件不再读盘，只返回变化过的（越开发越省）。
 */
export async function buildCodeMap(root, { maxChars = 6000, maxFiles = 400, previous = null } = {}) {
  const walked = await walkCode(root, { maxFiles })
  const before = (previous && previous.files) || {}
  const files = {}
  const changed = []
  let unchanged = 0
  let empty = 0
  for (const item of walked) {
    const seen = before[item.rel]
    if (seen && seen.size === item.size && seen.mtime === item.mtime) {
      files[item.rel] = seen
      unchanged += 1
      continue
    }
    let text = ''
    try {
      text = await fs.readFile(item.file, 'utf8')
    } catch {
      continue
    }
    const symbols = outlineOf(text)
    if (symbols.length === 0) {
      empty += 1
    }
    files[item.rel] = { size: item.size, mtime: item.mtime, symbols }
    changed.push(item.rel)
  }
  const ordered = Object.keys(files).sort()
  let out = ''
  let truncated = false
  for (const rel of ordered) {
    const entry = files[rel]
    if (!entry.symbols || entry.symbols.length === 0) continue
    const block = renderOutline(rel, entry.symbols)
    if (out.length + block.length + 1 > maxChars) {
      truncated = true
      break
    }
    out += (out ? '\n' : '') + block
  }
  const header = '仓库地图：' + ordered.length + ' 个文件，' + changed.length + ' 个有变化（另有 ' + unchanged + ' 个未变、' + empty + ' 个无顶层符号）'
  const text = out
    ? header + '\n' + out + (truncated ? '\n…（已按 maxChars 截断，用 pdsh_code_slice 看具体文件）' : '')
    : header + '\n（没有可显示的文件；用 glob/grep 直接定位）'
  return { map: { version: 1, files }, changed, unchanged, empty, files: ordered.length, text, truncated }
}

const KIND_TO_SYMBOL = new Set(['fn', 'class', 'iface', 'type'])

/**
 * 按符号名或行区间取切片：返回范围文本 + 文件符号表 + 总行数。
 */
export async function sliceFile(root, rel, { symbol = '', start = 0, end = 0, maxChars = 4000 } = {}) {
  const file = path.join(root, ...String(rel).split('/'))
  const text = await fs.readFile(file, 'utf8')
  const lines = text.split(/\r?\n/)
  const symbols = outlineOf(text)
  let from = Math.max(1, Number(start) || 1)
  let to = Number(end) || lines.length
  if (symbol) {
    const hit = symbols.find((s) => s.name === symbol) || symbols.find((s) => s.name.toLowerCase() === String(symbol).toLowerCase())
    if (!hit) return { ok: false, reason: 'symbol not found: ' + symbol, symbols }
    from = hit.line
    const next = symbols.find((s) => s.line > hit.line)
    to = next ? next.line - 1 : lines.length
  }
  to = Math.min(lines.length, Math.max(from, to))
  const body = lines.slice(from - 1, to).join('\n')
  const capped = body.length > maxChars
  const shown = capped ? body.slice(0, maxChars) + '\n…（截断，原 ' + body.length + ' 字符）' : body
  return {
    ok: true,
    file: rel,
    totalLines: lines.length,
    from,
    to,
    capped,
    returnedChars: shown.length,
    fullChars: text.length,
    savedTokens: Math.max(0, estimateTokens(text) - estimateTokens(shown)),
    outline: symbols.slice(0, 60),
    text: shown,
  }
}