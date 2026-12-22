/**
 * Agent 手艺提示词：读插件自带的 prompts/*.md（xQc 的 swarm-it、土豆姐的提示词），
 * 仿照 rules.js 的机制——读 markdown、按 token 预算合并、标注每个文件的去向。
 * 注入段直接索引来源文件，不再把心法硬编码进注入常量。
 */
import fs from 'node:fs/promises'

import { estimateTokens } from './core.js'

// xqcstack 的 swarm 两篇 + pstack 的 swarm + poteto-mode 合计 6172 tokens。
// 默认 7000：完整注入原文，不做删减（用户要求「完全把他们的提示词写入」）。
export const CRAFT_CAP_TOKENS = 7000
/** 单个提示词文件最多读这么多字符：pstack 的 poteto-mode 约 14KB，留足余量。 */
export const CRAFT_FILE_CAP_CHARS = 30000

const clean = (value) => String(value ?? '').trim()
const craftDir = () => new URL('../prompts/', import.meta.url)

async function listMarkdown() {
  try {
    const entries = await fs.readdir(craftDir(), { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && /\.(md|markdown|txt)$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'en'))
  } catch {
    return []
  }
}

async function readCraftFile(file) {
  try {
    const raw = clean(await fs.readFile(file, 'utf8'))
    if (!raw) return null
    if (raw.length <= CRAFT_FILE_CAP_CHARS) return { text: raw, truncated: false }
    return { text: raw.slice(0, CRAFT_FILE_CAP_CHARS), truncated: true }
  } catch {
    return null
  }
}

/**
 * 读全部手艺提示词。按 token 预算截断（按行切），并如实报告每个文件是整段、
 * 进了前几行、还是一行都没进——没进去的规矩等于不存在，必须能被看见。
 */
export async function loadCraftPrompts({ capTokens = CRAFT_CAP_TOKENS } = {}) {
  const files = []
  const blocks = []
  for (const name of await listMarkdown()) {
    const read = await readCraftFile(new URL(name, craftDir()))
    if (!read) continue
    files.push({ label: name, file: name, chars: read.text.length, truncated: read.truncated })
    const note = read.truncated ? `\n（${name} 超过 ${CRAFT_FILE_CAP_CHARS} 字符，已截断）` : ''
    blocks.push({ heading: name, body: `${read.text}${note}` })
  }

  if (!blocks.length) return { ok: false, text: '', chars: 0, tokens: 0, truncated: false, files: [], budget: { capTokens, kept: [] } }

  const merged = blocks.map((block) => `### ${block.heading}\n\n${block.body}`).join('\n\n')
  const cap = Math.max(100, Number(capTokens) || CRAFT_CAP_TOKENS)
  if (estimateTokens(merged) <= cap) {
    return {
      ok: true,
      text: merged,
      chars: merged.length,
      tokens: estimateTokens(merged),
      truncated: false,
      files,
      budget: { capTokens: cap, kept: blocks.map((block) => ({ label: block.heading, status: 'full', lines: 0 })) },
    }
  }

  const kept = []
  for (const line of merged.split('\n')) {
    const next = kept.concat(line).join('\n')
    if (estimateTokens(next) > cap) break
    kept.push(line)
  }
  const text = clean(kept.join('\n'))
  return {
    ok: Boolean(text),
    text,
    chars: text.length,
    tokens: estimateTokens(text),
    truncated: true,
    files,
    budget: { capTokens: cap, kept: keptLinesStatus(blocks, kept.length) },
  }
}

function keptLinesStatus(blocks, keptCount) {
  let cursor = 0
  return blocks.map((block, index) => {
    const bodyLines = block.body.split('\n')
    const total = 2 + bodyLines.length
    const available = Math.max(0, Math.min(total, keptCount - cursor))
    cursor += total + (index < blocks.length - 1 ? 1 : 0)
    if (available >= total) return { label: block.heading, status: 'full', lines: 0 }
    if (available <= 2) return { label: block.heading, status: 'dropped', lines: bodyLines.filter((line) => line.trim()).length }
    return { label: block.heading, status: 'partial', lines: bodyLines.length - (available - 2) }
  })
}

/** 被预算挤掉的文件，供注入尾注与 doctor 使用。 */
export function droppedCraft(loaded) {
  const kept = loaded?.budget?.kept ?? []
  return kept.filter((entry) => entry.status !== 'full')
}

/** 注入段：没有文件时返回空字符串，不占预算。 */
export function craftSection(loaded, { truncatedNote = true } = {}) {
  const text = clean(loaded?.text)
  if (!text) return ''
  const lost = droppedCraft(loaded)
  let note = ''
  if (loaded?.truncated && truncatedNote) {
    const cap = loaded?.budget?.capTokens ?? CRAFT_CAP_TOKENS
    note = `\n\n（手艺提示词超出 ${cap} token 预算，已截断；完整内容在 prompts/ 里）`
    if (lost.length) {
      const names = lost.map((entry) => `${entry.label}${entry.status === 'dropped' ? '（整段未注入）' : `（还有 ${entry.lines} 行未注入）`}`)
      note += `\n未进入注入的提示词：${names.join('、')} —— 要它生效就精简或提高 craftCapTokens。`
    }
  }
  return `## Agent 手艺提示词（prompts/*.md）\n\n${text}${note}`
}
