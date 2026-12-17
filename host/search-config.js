/**
 * pdsh_search 的 API key 存储：独立文件 ~/.dsh/powerdsh/search.json。
 *
 * 为什么不放进项目 .pdsh/config.json：
 *   config.save 会把 .pdsh/ 用 `git add -A -f` 提交进 PowerDSH 记忆分支，
 *   按键进项目配置等于把密钥写进 git 历史，且响应会回显整份 config。
 * 为什么不放 ~/.dsh/powerdsh/config.json：
 *   那是全局配置，loadConfig('~global') 会把 DEFAULT_CONFIG 全量合进来并多处投影；
 *   独立文件让 key 只在搜索路径被读，泄露面最小。
 *
 * 明文落盘（本机用户目录），不进任何 git、不进备份、不回显明文。
 * 环境变量优先级更高：后端已有的 GITHUB_TOKEN / BRAVE_SEARCH_API_KEY /
 * SEMANTIC_SCHOLAR_API_KEY / OPENALEX_KEY 覆盖这里的值，便于 CI/临时覆盖。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { globalDir } from './core.js'

export const SEARCH_KEY_FILE = () => path.join(globalDir(), 'search.json')
export const SEARCH_KEY_NAMES = ['githubToken', 'braveSearchKey', 'semanticScholarKey', 'openAlexKey']

/** 掩码：只露前 4 后 4，长度 ≤8 的全遮，空值回空串。 */
export function maskKey(value) {
  const text = String(value ?? '')
  if (!text) return ''
  if (text.length <= 8) return '*'.repeat(text.length)
  return `${text.slice(0, 4)}${'*'.repeat(Math.max(4, text.length - 8))}${text.slice(-4)}`
}

export async function readSearchKeys({ file = SEARCH_KEY_FILE() } = {}) {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    const out = {}
    for (const name of SEARCH_KEY_NAMES) if (typeof data?.[name] === 'string') out[name] = data[name]
    return out
  } catch {
    return {}
  }
}

/**
 * 保存 key：只写非空字符串；传 '' 表示清除。返回掩码后的当前值，绝不回显明文。
 */
export async function saveSearchKeys(patch, { file = SEARCH_KEY_FILE() } = {}) {
  const current = await readSearchKeys({ file })
  const next = { ...current }
  for (const name of SEARCH_KEY_NAMES) {
    if (!(name in patch)) continue
    const value = patch[name] === null || patch[name] === undefined ? '' : String(patch[name]).trim()
    if (value) next[name] = value
    else delete next[name]
  }
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, encoding: 'utf8' })
  const masked = {}
  for (const name of SEARCH_KEY_NAMES) masked[name] = maskKey(next[name])
  return { ok: true, file, keys: masked }
}

/** 搜索时读取：合并独立文件里的 key（环境变量由 search-tools 自己优先读取）。 */
export async function loadSearchKeys({ file = SEARCH_KEY_FILE() } = {}) {
  return readSearchKeys({ file })
}
