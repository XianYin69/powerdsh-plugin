/**
 * 规则目录（Kilo Code 的 rules 形状）：不是一个大 rules.md，而是按来源分目录的
 * 多个 markdown，确定性合并成一段注入文本。
 *
 * 来源与顺序（先全局、后项目、最后模式，越靠后越具体）：
 *   1. `~/.dsh/powerdsh/rules/*.md`            全局规则
 *   2. `<root>/.pdsh/rules/*.md`               项目规则
 *   3. `<root>/.pdsh/rules.md`                 老的单文件（继续支持）
 *   4. `<root>/.pdsh/modes/<mode>/rules/*.md`  当前模式的规则
 *   5. `<root>/.pdsh/rules-<mode>/*.md`        Kilo 的 rules-<mode> 命名
 *
 * 目录内按文件名排序，所以同一批文件永远产出同一段文本——注入前缀不会漂移。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, estimateTokens, exists, pdshDir } from './core.js'

export const RULES_CAP_TOKENS = 900
/** 单个规则文件最多读这么多字符：一个文件不该独占整段预算。 */
export const RULE_FILE_CAP_CHARS = 4000

const clean = (value) => String(value ?? '').trim()

async function listMarkdown(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && /\.(md|markdown|txt)$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'en'))
  } catch {
    return []
  }
}

/**
 * 收集所有规则来源。返回的每一项都是「一个可直接读的文件」。
 * `mode` 为空时不找模式级规则。
 */
export async function ruleSources(root, { home = dshHome(), mode = '' } = {}) {
  const sources = []
  const push = (scope, label, file) => sources.push({ scope, label, file })

  const globalDir = path.join(home, 'powerdsh', 'rules')
  for (const name of await listMarkdown(globalDir)) push('global', '全局', path.join(globalDir, name))

  if (root) {
    const projectDir = path.join(pdshDir(root), 'rules')
    for (const name of await listMarkdown(projectDir)) push('project', '项目', path.join(projectDir, name))

    const legacy = path.join(pdshDir(root), 'rules.md')
    if (await exists(legacy)) push('project', '项目', legacy)

    const modeName = clean(mode)
    if (modeName) {
      const modeDir = path.join(pdshDir(root), 'modes', modeName, 'rules')
      for (const name of await listMarkdown(modeDir)) push('mode', `模式 ${modeName}`, path.join(modeDir, name))
      const kiloDir = path.join(pdshDir(root), `rules-${modeName}`)
      for (const name of await listMarkdown(kiloDir)) push('mode', `模式 ${modeName}`, path.join(kiloDir, name))
    }
  }

  return sources
}

/** 读一个规则文件，超长截断并标注。 */
async function readRuleFile(file) {
  try {
    const raw = clean(await fs.readFile(file, 'utf8'))
    if (!raw) return null
    if (raw.length <= RULE_FILE_CAP_CHARS) return { text: raw, truncated: false }
    return { text: raw.slice(0, RULE_FILE_CAP_CHARS), truncated: true }
  } catch {
    return null
  }
}

/**
 * 合并所有规则。按 token 预算截断（按行切，避免切碎句子），
 * 并如实报告「读了哪些文件、有没有截断」。
 */
export async function loadRules(root, { home = dshHome(), mode = '', capTokens = RULES_CAP_TOKENS } = {}) {
  const sources = await ruleSources(root, { home, mode })
  const files = []
  const blocks = []

  for (const source of sources) {
    const read = await readRuleFile(source.file)
    if (!read) continue
    const name = path.basename(source.file)
    const heading = source.label === '项目' && name === 'rules.md' ? 'rules.md' : `${source.label}/${name}`
    const note = read.truncated ? `\n（${name} 超过 ${RULE_FILE_CAP_CHARS} 字符，已截断）` : ''
    files.push({ scope: source.scope, label: heading, file: source.file, chars: read.text.length, truncated: read.truncated })
    blocks.push(`### ${heading}\n\n${read.text}${note}`)
  }

  if (!blocks.length) return { ok: false, text: '', chars: 0, tokens: 0, truncated: false, files: [] }

  const merged = blocks.join('\n\n')
  const cap = Math.max(100, Number(capTokens) || RULES_CAP_TOKENS)
  if (estimateTokens(merged) <= cap) {
    return { ok: true, text: merged, chars: merged.length, tokens: estimateTokens(merged), truncated: false, files }
  }

  const kept = []
  for (const line of merged.split('\n')) {
    const next = kept.concat(line).join('\n')
    if (estimateTokens(next) > cap) break
    kept.push(line)
  }
  const text = clean(kept.join('\n'))
  return { ok: Boolean(text), text, chars: text.length, tokens: estimateTokens(text), truncated: true, files }
}

/** 注入段。没有规则时返回空字符串，不占预算。 */
export function rulesSection(rules, { truncatedNote = true } = {}) {
  const text = clean(rules?.text)
  if (!text) return ''
  const note = rules?.truncated && truncatedNote ? `\n\n（规则超出 ${RULES_CAP_TOKENS} token 预算，已截断；完整内容在文件里）` : ''
  return `## 规则（.pdsh/rules/*.md）\n\n${text}${note}`
}
