/**
 * 用户自定义提示词 + 模式（Kilo Code 风格，全部本地文件，不联网）。
 *
 * 两级自定义指令：全局 ~/.dsh/powerdsh/prompt.md 与项目 .pdsh/prompt.md；
 * 模式沿用 Kilo 的形状：.pdsh/modes/<name>.md 带 frontmatter 的角色定义 +
 * 模型参数（temperature/topP/maxTokens/reasoningEffort）+ 这一模式允许的工具。
 *
 * 参数真正生效的地方是宿主 `agent/request` 瀑布：返回的 config 会带
 * { temperature, topP, maxTokens, reasoningEffort }。工具限制走 `ctx.tools.guard`，
 * 强制层；提示层也会写明同一份清单，两层口径一致。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, estimateTokens, exists, isGlobalScope, pdshDir, writeText } from './core.js'

export const PROMPT_CAP_TOKENS = 3000
export const MODE_CAP_TOKENS = 600
export const MAX_PROMPT_CHARS = 120000
/** 任何模式下都允许的工具：问用户、以及 PowerDSH 自己的编排工具。 */
export const ALWAYS_ALLOWED = ['ask_user_question', 'ask_user']

const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

function numberOrNull(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** 空串/空值 = 「没设置」（Number('') 是 0，不能当作用户设了 0）。 */
function explicitNumber(value) {
  if (value === '' || value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function globalPromptPath(home = dshHome()) {
  return path.join(home, 'powerdsh', 'prompt.md')
}

export function projectPromptPath(root) {
  return path.join(pdshDir(root), 'prompt.md')
}

export function modesDir(root) {
  return path.join(pdshDir(root), 'modes')
}

/** 全局模式目录：跨项目可用的模式。 */
export function globalModesDir(home = dshHome()) {
  return path.join(home, 'powerdsh', 'modes')
}

export function modePath(root, name) {
  return path.join(modesDir(root), `${safeName(name)}.md`)
}

/** 模式名进文件名：只留字母数字与 CJK，其余折成 -。 */
export function safeName(name) {
  const text = String(name ?? '').trim().toLowerCase()
  const cleaned = text.replace(/[^a-z0-9\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'mode'
}

/** 按 token 上限截断（按行切，避免切碎句子）；截断有明确标注。 */
export function capText(text, capTokens, { label = '' } = {}) {
  const raw = String(text ?? '').trim()
  if (!raw) return { ok: false, text: '', chars: 0, tokens: 0, truncated: false }
  const cap = Math.max(50, numberOrNull(capTokens) ?? PROMPT_CAP_TOKENS)
  if (estimateTokens(raw) <= cap) return { ok: true, text: raw, chars: raw.length, tokens: estimateTokens(raw), truncated: false }
  const kept = []
  for (const line of raw.split('\n')) {
    const next = kept.concat(line).join('\n')
    if (estimateTokens(next) > cap) break
    kept.push(line)
  }
  const body = kept.join('\n').trim()
  return {
    ok: Boolean(body),
    text: body,
    chars: body.length,
    tokens: estimateTokens(body),
    truncated: true,
    note: `${label || '这段'}超出预算（${cap} tokens），已按行截断`,
  }
}

/** frontmatter 解析：只认 key: value 的简单形状，值里允许中文与空格。 */
export function parseMode(text, fallbackName = '') {
  const raw = String(text ?? '').trim()
  const mode = { name: oneLine(fallbackName), description: '', role: '', tools: [], temperature: null, topP: null, maxTokens: null, reasoningEffort: '' }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!match) {
    mode.role = raw
    return mode
  }
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const key = line.slice(0, at).trim().toLowerCase()
    const value = line.slice(at + 1).trim()
    if (!value) continue
    if (key === 'name') mode.name = oneLine(value)
    else if (key === 'description') mode.description = oneLine(value)
    else if (key === 'temperature') mode.temperature = numberOrNull(value)
    else if (key === 'topp') mode.topP = numberOrNull(value)
    else if (key === 'maxtokens') mode.maxTokens = numberOrNull(value)
    else if (key === 'reasoningeffort') mode.reasoningEffort = oneLine(value)
    else if (key === 'tools') mode.tools = value.split(/[,，]/).map((entry) => oneLine(entry)).filter(Boolean)
  }
  mode.role = match[2].trim()
  return mode
}

export function renderMode(mode = {}) {
  const name = oneLine(mode.name) || 'mode'
  const lines = ['---', `name: ${name}`]
  if (oneLine(mode.description)) lines.push(`description: ${oneLine(mode.description)}`)
  if (numberOrNull(mode.temperature) !== null) lines.push(`temperature: ${numberOrNull(mode.temperature)}`)
  if (numberOrNull(mode.topP) !== null) lines.push(`topP: ${numberOrNull(mode.topP)}`)
  if (numberOrNull(mode.maxTokens) !== null) lines.push(`maxTokens: ${numberOrNull(mode.maxTokens)}`)
  if (oneLine(mode.reasoningEffort)) lines.push(`reasoningEffort: ${oneLine(mode.reasoningEffort)}`)
  if (Array.isArray(mode.tools) && mode.tools.length) lines.push(`tools: ${mode.tools.join(', ')}`)
  lines.push('---', '', String(mode.role ?? '').trim(), '')
  return lines.join('\n')
}

/** 项目配置里的参数（空串/0 都表示「不覆盖」，别把默认值当成用户的选择）。 */
export function paramsFromConfig(config = {}) {
  const params = {}
  const temperature = explicitNumber(config.modelTemperature)
  if (temperature !== null && temperature >= 0 && temperature <= 2) params.temperature = temperature
  const topP = explicitNumber(config.modelTopP)
  if (topP !== null && topP > 0 && topP <= 1) params.topP = topP
  const maxTokens = explicitNumber(config.modelMaxTokens)
  if (maxTokens !== null && maxTokens >= 64) params.maxTokens = Math.floor(maxTokens)
  const effort = oneLine(config.modelReasoningEffort)
  if (effort) params.reasoningEffort = effort
  return params
}

function fromModeOf(mode) {
  return paramsFromConfig({
    modelTemperature: mode?.temperature ?? '',
    modelTopP: mode?.topP ?? '',
    modelMaxTokens: mode?.maxTokens ?? '',
    modelReasoningEffort: mode?.reasoningEffort ?? '',
  })
}

export function resolveParams({ config = {}, mode = null } = {}) {
  const base = paramsFromConfig(config)
  const fromMode = fromModeOf(mode)
  const params = { ...base, ...fromMode }
  return { params, source: Object.keys(fromMode).length ? 'mode' : Object.keys(base).length ? 'config' : 'none' }
}

/**
 * 把参数并进请求 config（纯函数）。只碰显式设置过的键；reasoningEffort 空串表示「不覆盖」。
 * 宿主认不认这些键由它决定——我们只保证「用户设了就会出现在请求 config 里」。
 */
export function applyParamsToConfig(config, params = {}) {
  if (!config || typeof config !== 'object') return config
  const patch = {}
  for (const key of ['temperature', 'topP', 'maxTokens', 'reasoningEffort']) {
    const value = params?.[key]
    if (value === undefined || value === null) continue
    if (key === 'reasoningEffort' && !String(value).trim()) continue
    patch[key] = value
  }
  return Object.keys(patch).length ? { ...config, ...patch } : config
}

/** 工具限制：模式没写 tools 就是全放开；写了就是白名单（永远放行 ALWAYS_ALLOWED 与 pdsh_*）。 */
export function modeToolAllowed(name, mode, { always = ALWAYS_ALLOWED } = {}) {
  if (!mode || !Array.isArray(mode.tools) || !mode.tools.length) return true
  const tool = String(name ?? '')
  if (!tool) return true
  if (always.includes(tool)) return true
  if (tool.startsWith('pdsh_')) return true
  return mode.tools.includes(tool)
}

export async function readTextFile(file) {
  try {
    if (!(await exists(file))) return ''
    return String(await fs.readFile(file, 'utf8'))
  } catch {
    return ''
  }
}

export async function readCustomPrompts(root, { home = dshHome() } = {}) {
  const project = await readTextFile(projectPromptPath(root))
  const global = await readTextFile(globalPromptPath(home))
  return {
    project: { path: projectPromptPath(root), chars: project.trim().length },
    global: { path: globalPromptPath(home), chars: global.trim().length },
    projectText: project,
    globalText: global,
  }
}

export async function saveCustomPrompt(root, { scope = 'project', text = '', home = dshHome() } = {}) {
  const body = String(text ?? '').slice(0, MAX_PROMPT_CHARS)
  const file = scope === 'global' ? globalPromptPath(home) : projectPromptPath(root)
  await writeText(file, body ? (body.endsWith('\n') ? body : `${body}\n`) : '')
  return { ok: true, scope: scope === 'global' ? 'global' : 'project', path: file, chars: body.trim().length }
}

export async function deleteCustomPrompt(root, { scope = 'project', home = dshHome() } = {}) {
  const file = scope === 'global' ? globalPromptPath(home) : projectPromptPath(root)
  await fs.rm(file, { force: true })
  return { ok: true, scope, path: file, removed: true }
}

/**
 * 模式也分两级：全局 `~/.dsh/powerdsh/modes/` + 项目 `.pdsh/modes/`。
 * 同名时项目覆盖全局（项目更具体），返回的每个模式都标出 `scope`。
 */
export async function listModes(root, { home = dshHome() } = {}) {
  const byId = new Map()
  const collect = async (dir, scope) => {
    const names = await fs.readdir(dir).catch(() => [])
    for (const name of names.filter((entry) => entry.endsWith('.md')).sort()) {
      const id = name.replace(/\.md$/, '')
      const mode = parseMode(await readTextFile(path.join(dir, name)), id)
      byId.set(id, {
        id,
        scope,
        name: mode.name || id,
        description: mode.description,
        tools: mode.tools,
        params: fromModeOf(mode),
      })
    }
  }
  await collect(globalModesDir(home), 'global')
  if (!isGlobalScope(root)) await collect(modesDir(root), 'project')
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'))
}

/** 读一个模式：项目优先，找不到再看全局。 */
export async function readMode(root, name, { home = dshHome() } = {}) {
  const id = safeName(name)
  const candidates = isGlobalScope(root) ? [globalModesDir(home)] : [modesDir(root), globalModesDir(home)]
  for (const dir of candidates) {
    const text = await readTextFile(path.join(dir, `${id}.md`))
    if (!text.trim()) continue
    const mode = parseMode(text, id)
    return { ...mode, id, scope: dir === globalModesDir(home) ? 'global' : 'project' }
  }
  return null
}

export async function saveMode(root, { name, text }) {
  const id = safeName(name)
  if (!String(text ?? '').trim()) return { ok: false, reason: 'mode text is required' }
  const mode = parseMode(text, id)
  await writeText(modePath(root, id), renderMode({ ...mode, name: mode.name || id }))
  return { ok: true, id, path: modePath(root, id), mode }
}

/** 注入段：自定义指令 + 当前模式；空则返回空字符串（没有配置就不花 token）。 */
export function customSection({ project = '', global = '', mode = null, capTokens = PROMPT_CAP_TOKENS, modeCapTokens = MODE_CAP_TOKENS } = {}) {
  const chunks = []
  const projectText = String(project ?? '').trim()
  const globalText = String(global ?? '').trim()
  if (projectText || globalText) {
    chunks.push('## 用户自定义指令')
    if (projectText) {
      const capped = capText(projectText, capTokens, { label: '项目自定义指令' })
      chunks.push(`项目（.pdsh/prompt.md）：\n${capped.text}${capped.truncated ? `\n（${capped.note}）` : ''}`)
    }
    if (globalText) {
      const capped = capText(globalText, capTokens, { label: '全局自定义指令' })
      chunks.push(`全局（~/.dsh/powerdsh/prompt.md）：\n${capped.text}${capped.truncated ? `\n（${capped.note}）` : ''}`)
    }
  }
  if (mode && String(mode.role ?? '').trim()) {
    const capped = capText(mode.role, modeCapTokens, { label: '模式角色定义' })
    const tools = Array.isArray(mode.tools) && mode.tools.length ? `\n工具白名单：${mode.tools.join(', ')}（只允许这些工具；pdsh_* 与 ask_user_question 始终可用）` : ''
    chunks.push(`## 当前模式：${oneLine(mode.name) || mode.id || 'mode'}${mode.description ? `（${oneLine(mode.description)}）` : ''}\n${capped.text}${capped.truncated ? `\n（${capped.note}）` : ''}${tools}`)
  }
  return chunks.join('\n\n')
}
