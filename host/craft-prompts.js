/**
 * Agent 手艺提示词（仿 pdsh 记忆注入）：完整原文留在 prompts/xqc/*.md 与
 * prompts/poteto/*.md，注入段**只给索引片段**（每个 skill 的 name + 一句
 * description）。开关开的组，注入段末尾明确指引模型用 `pdsh_file` 读该组完整
 * 原文——只给索引不等于读完，不许凭一句话描述冒充读了原文。
 *
 * 语义适配（PowerDSH 与 xQc 原始提示词的差别）：原文是「用户说 swarm it 才
 * swarm」；PowerDSH 里 **swarm 是默认动作**，遇到可拆的任务自己拆，不等用户喊。
 */
import fs from 'node:fs/promises'

import { estimateTokens } from './core.js'

export const CRAFT_CAP_TOKENS = 2400
/** 单条 description 进索引时最多这么多字符，超了截断。 */
export const CRAFT_DESC_CHARS = 70

const clean = (value) => String(value ?? '').trim()
const promptsRoot = () => new URL('../prompts/', import.meta.url)

const GROUPS = [
  { dir: 'xqc', label: 'xQc（xqcstack）' },
  { dir: 'poteto', label: '土豆姐（poteto / pstack）' },
]

/** 从 SKILL.md 的 frontmatter 取 name 与 description；没有 frontmatter 就跳过。 */
function parseMeta(text) {
  const raw = String(text ?? '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
  if (!match) return null
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const key = line.slice(0, at).trim().toLowerCase()
    let value = line.slice(at + 1).trim()
    value = value.replace(/^["']|["']$/g, '').trim()
    if (key === 'name' || key === 'description') meta[key] = value
  }
  return meta.name ? meta : null
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/**
 * 扫描 prompts/<group>/*.md，读 frontmatter，产出索引条目。
 * 返回 [{group, label, name, description, file, body}]；body 是去掉 frontmatter 的正文，
 * 不进上下文（索引只给 description），需要时用 pdsh_file 读 file 全文。
 */
export async function loadCraftIndex() {
  const entries = []
  for (const group of GROUPS) {
    let names = []
    try {
      const dirents = await fs.readdir(new URL(`${group.dir}/`, promptsRoot()), { withFileTypes: true })
      names = dirents.filter((d) => d.isFile() && /\.md$/i.test(d.name)).map((d) => d.name).sort((a, b) => a.localeCompare(b, 'en'))
    } catch {
      continue
    }
    for (const name of names) {
      let text = ''
      try {
        text = await fs.readFile(new URL(`${group.dir}/${name}`, promptsRoot()), 'utf8')
      } catch {
        continue
      }
      const meta = parseMeta(text)
      if (!meta) continue
      const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
      entries.push({
        group: group.dir,
        label: group.label,
        name: meta.name,
        description: clip(meta.description ?? '', CRAFT_DESC_CHARS),
        file: `prompts/${group.dir}/${name}`,
        body,
      })
    }
  }
  return entries
}

/**
 * 注入段：**只给索引片段**（name + 一句 description）+ 默认主动 swarm 的适配规则。
 * 开关开的组，末尾明确指引模型用 `pdsh_file` 读该组完整原文——只读了索引不算读过原文。
 * 按 capTokens 截断索引（仿 rules：只保留预算内的条目，并标注哪些 skill 没进索引——
 * 它们仍在 prompts/ 里，需要时用 pdsh_file 读）。没有文件时返回空串。
 *
 * groups：要注入的分组（['xqc','poteto'] 的子集）；null/省略 = 全部。
 * 设置页「附加功能」的逐人开关（craftXqc / craftPoteto）走这里，读取指引也跟着分组开关走。
 */
export function craftSection(entries, { capTokens = CRAFT_CAP_TOKENS, groups = null } = {}) {
  const wanted = Array.isArray(groups) && groups.length ? GROUPS.filter((g) => groups.includes(g.dir)) : (Array.isArray(groups) ? [] : GROUPS)
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.name && wanted.some((g) => g.dir === e.group)) : []
  if (!list.length) return ''
  const cap = Math.max(200, Number(capTokens) || CRAFT_CAP_TOKENS)
  const head = [
    '## Agent 手艺提示词（只给索引；开关开的组，动手前必须用 pdsh_file 读原文）',
    '',
    '默认动作（不必等用户说）：遇到可拆成 ≥2 个互不依赖分片的任务，**自己 swarm**——拆片、并行派 subagent、主上下文只收结论验收；不要等用户喊 "swarm it"。',
    '目标优先于步骤：用户给的是要什么，不是怎么做；目标定得大胆会逼出换结构/换算法的解法。做完给可复核证据，跑不出就明说没验。',
    '暗含的施压与教学：把目标许到极端才逼得出换结构/换算法的解法——而且这强度压在**任何**目标上，不止许愿编程：写代码、做产品、出文档、定方案、查研究、办生活里的事、做设计、定决策，用户把目标许到多离谱就按那个量级逼出换打法，不许把范围缩回「写代码」；用户说得模糊时，先当他的领域翻译再动手——把他的一句话换成 3-5 个专业术语、每个术语一句话解释并点出它对应他话里哪一块，别顺着一个模糊说法糊弄过去；不许迎合、不许说假话，反驳要带证据和更强的替代方案。',
    '',
  ].join('\n')
  const kept = []
  const dropped = []
  let indexText = ''
  for (const group of wanted) {
    const rows = list.filter((e) => e.group === group.dir)
    if (!rows.length) continue
    const blockLines = [`### ${group.label}`]
    for (const row of rows) {
      const line = `- ${row.name}：${row.description}`
      const next = `${indexText}\n${blockLines.join('\n')}\n${line}\n`
      if (estimateTokens(next) > cap) {
        dropped.push(row.name)
        continue
      }
      blockLines.push(line)
      kept.push(row.name)
    }
    if (blockLines.length > 1) {
      const switchName = group.dir === 'xqc' ? 'craftXqc' : 'craftPoteto'
      blockLines.push(
        `（${switchName} 已开：动手前用 \`pdsh_file\` 读 \`prompts/${group.dir}/<name>.md\` 的完整原文，索引里的 name 就是文件名；只读了索引不算读过原文。）`,
      )
      indexText = `${indexText}\n${blockLines.join('\n')}\n`
    }
  }
  const text = indexText ? `${head}\n${indexText}` : head
  let out = text
  if (dropped.length) {
    out += `\n（索引超出 ${cap} token 预算，${dropped.length} 个 skill 未列入：${dropped.slice(0, 12).join('、')}${dropped.length > 12 ? '…' : ''}；原文在 prompts/ 里，用 pdsh_file 读）`
  }
  return out.trim()
}

/** 兼容旧调用：只需索引文本。groups 与 craftSection 同义（逐人开关用）。 */
export async function loadCraftPrompts({ capTokens = CRAFT_CAP_TOKENS, groups = null } = {}) {
  const entries = await loadCraftIndex()
  const cap = Math.max(200, Number(capTokens) || CRAFT_CAP_TOKENS)
  const text = craftSection(entries, { capTokens: cap, groups })
  return {
    ok: Boolean(text),
    text,
    chars: text.length,
    tokens: estimateTokens(text),
    truncated: text.includes('未列入'),
    files: entries.map((e) => ({ label: e.name, file: e.file })),
    budget: { capTokens: cap, kept: [] },
  }
}
