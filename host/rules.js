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
/**
 * 截断后每个文件的实际命运：full（整段进注入）/ partial（进了前几行）/ dropped（一行都没进）。
 *
 * 为什么需要它：`rules.md` 里写过「改完立刻 import 冒烟」这条硬规矩，但它排在
 * 预算线之外，**从未进过注入**——文件在、规矩等于不存在，而且没有任何提示。
 * 真实代价是一次 `Unexpected strict mode reserved word` 把整个插件拖垮，
 * 而这条规矩本来就是为了挡它写的。所以「哪些规则没进去」必须能被看见。
 *
 * 判据按**位置**算，不按行内容：合并是顺序拼接、截断是保留前 N 行，所以
 * 每个块落在 [cursor, cursor+total) 这段里。用内容判会栽在重复行上
 * （同一句写 40 遍的规则，去重后「丢了几行」算成 0）。
 */
function keepStatus(blocks, keptCount) {
  let cursor = 0
  return blocks.map((block, index) => {
    const bodyLines = block.body.split('\n')
    const total = 2 + bodyLines.length // heading + 空行 + body
    const available = Math.max(0, Math.min(total, keptCount - cursor))
    cursor += total + (index < blocks.length - 1 ? 1 : 0) // 块之间由 '\n\n' 多出一个空行
    if (available >= total) return { label: block.heading, status: 'full', lines: 0 }
    if (available <= 2) {
      return { label: block.heading, status: 'dropped', lines: bodyLines.filter((line) => line.trim()).length }
    }
    return { label: block.heading, status: 'partial', lines: bodyLines.length - (available - 2) }
  })
}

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
    blocks.push({ heading, body: `${read.text}${note}` })
  }

  if (!blocks.length) return { ok: false, text: '', chars: 0, tokens: 0, truncated: false, files: [], budget: { capTokens, kept: [] } }

  const merged = blocks.map((block) => `### ${block.heading}\n\n${block.body}`).join('\n\n')
  const cap = Math.max(100, Number(capTokens) || RULES_CAP_TOKENS)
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
    budget: { capTokens: cap, kept: keepStatus(blocks, kept.length) },
  }
}

/** 被预算挤掉的文件，供注入尾注与 doctor 使用。 */
export function droppedRules(rules) {
  const kept = rules?.budget?.kept ?? []
  return kept.filter((entry) => entry.status !== 'full')
}

/** 注入段。没有规则时返回空字符串，不占预算。 */
export function rulesSection(rules, { truncatedNote = true } = {}) {
  const text = clean(rules?.text)
  if (!text) return ''
  const lost = droppedRules(rules)
  let note = ''
  if (rules?.truncated && truncatedNote) {
    const cap = rules?.budget?.capTokens ?? RULES_CAP_TOKENS
    note = `\n\n（规则超出 ${cap} token 预算，已截断；完整内容在文件里）`
    if (lost.length) {
      const names = lost.map((entry) => `${entry.label}${entry.status === 'dropped' ? '（整段未注入）' : `（还有 ${entry.lines} 行未注入）`}`)
      note += `\n未进入注入的规则：${names.join('、')} —— 这些规矩现在**不会**约束我，要它生效就精简或提高 rulesTokens。`
    }
  }
  return `## 规则（.pdsh/rules/*.md）\n\n${text}${note}`
}
