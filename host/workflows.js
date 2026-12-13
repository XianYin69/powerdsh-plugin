/**
 * 工作流（Kilo Code 的 workflows 形状）：`.pdsh/workflows/<name>.md` 里的可复用步骤，
 * 用 `/<name>` 的语义调用——在 DSH 里由 `pdsh_workflow` 工具取正文，
 * 系统提示里只放一份短索引（名字 + 一行说明），正文按需再取。
 *
 * frontmatter 可选：`description` 一行说明；正文就是步骤。没有 frontmatter 时
 * 用第一个非空行当说明。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, exists, pdshDir } from './core.js'

export const WORKFLOW_BODY_CAP_CHARS = 8000

const clean = (value) => String(value ?? '').trim()

export function workflowsDir(root) {
  return path.join(pdshDir(root), 'workflows')
}

export function globalWorkflowsDir(home = dshHome()) {
  return path.join(home, 'powerdsh', 'workflows')
}

/** 工作流名字要能当文件名用：去掉路径分隔符与上跳。 */
export function safeWorkflowName(name) {
  const value = clean(name).replace(/\.md$/i, '')
  const safe = value.replace(/[\\/:*?"<>|]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.\s]+|[.\s]+$/g, '')
  return safe || ''
}

/** 极简 frontmatter：只认 `key: value` 的标量，够用且不引依赖。 */
export function parseFrontmatter(text) {
  const raw = String(text ?? '')
  const match = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { meta: {}, body: raw.trim() }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^\s*([A-Za-z][\w-]*)\s*:\s*(.*)$/)
    if (pair) meta[pair[1].toLowerCase()] = clean(pair[2])
  }
  return { meta, body: match[2].trim() }
}

function describe(meta, body) {
  const explicit = clean(meta?.description)
  if (explicit) return explicit
  const firstLine = clean(body).split(/\r?\n/).find((line) => clean(line) && !/^#/.test(clean(line)))
  return clean(firstLine).slice(0, 120)
}

async function listNames(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && /\.(md|markdown)$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'en'))
  } catch {
    return []
  }
}

/**
 * 列出所有工作流。同名时项目覆盖全局（项目更具体）。
 */
export async function listWorkflows(root, { home = dshHome() } = {}) {
  const byName = new Map()

  for (const name of await listNames(globalWorkflowsDir(home))) {
    const file = path.join(globalWorkflowsDir(home), name)
    const text = await fs.readFile(file, 'utf8').catch(() => '')
    const { meta, body } = parseFrontmatter(text)
    byName.set(safeWorkflowName(name), { name: safeWorkflowName(name), scope: 'global', file, description: describe(meta, body), chars: body.length })
  }

  if (root) {
    for (const name of await listNames(workflowsDir(root))) {
      const file = path.join(workflowsDir(root), name)
      const text = await fs.readFile(file, 'utf8').catch(() => '')
      const { meta, body } = parseFrontmatter(text)
      byName.set(safeWorkflowName(name), { name: safeWorkflowName(name), scope: 'project', file, description: describe(meta, body), chars: body.length })
    }
  }

  return [...byName.values()].filter((entry) => entry.name).sort((a, b) => a.name.localeCompare(b.name, 'en'))
}

/** 取一个工作流的正文；项目优先，找不到就是找不到（不猜）。 */
export async function readWorkflow(root, name, { home = dshHome() } = {}) {
  const wanted = safeWorkflowName(name)
  if (!wanted) return { ok: false, reason: 'workflow name is required' }
  const list = await listWorkflows(root, { home })
  const found = list.find((entry) => entry.name === wanted)
  if (!found) return { ok: false, reason: `没有名为 ${wanted} 的工作流`, available: list.map((entry) => entry.name) }
  const text = await fs.readFile(found.file, 'utf8').catch(() => '')
  if (!text) return { ok: false, reason: `工作流文件读不到：${found.file}` }
  const { meta, body } = parseFrontmatter(text)
  const capped = body.length > WORKFLOW_BODY_CAP_CHARS
  return {
    ok: true,
    name: found.name,
    scope: found.scope,
    file: found.file,
    description: describe(meta, body),
    body: capped ? body.slice(0, WORKFLOW_BODY_CAP_CHARS) : body,
    truncated: capped,
    chars: body.length,
  }
}

/** 系统提示里的短索引：名字 + 一行说明。没有工作流时返回空字符串。 */
export function workflowIndexSection(list) {
  const entries = Array.isArray(list) ? list : []
  if (!entries.length) return ''
  const lines = entries.map((entry) => `- \`/${entry.name}\`${entry.description ? ` — ${entry.description}` : ''}`)
  return ['## 工作流（.pdsh/workflows/*.md）', '', ...lines, '', '取正文用 `pdsh_workflow {action:"get", name:"<名字>"}`，按里面的步骤做。'].join('\n')
}
