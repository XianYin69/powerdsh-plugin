/**
 * Agent 手艺提示词（仿 pdsh 记忆注入）：完整原文留在 prompts/xqc/*.md 与
 * prompts/poteto/*.md。大部分只注入**索引片段**（每个 skill 的 name + 一句
 * description），正文按需用 pdsh_file 读；但少数「根节点」skill（用户拍板：
 * 做任务前必读）的**完整正文直接常驻注入**——它们不读就不起作用，索引里
 * 一条 description 等于没说。
 *
 * 语义适配（PowerDSH 与 xQc 原始提示词的差别）：原文是「用户说 swarm it 才
 * swarm」；PowerDSH 里 **swarm 是默认动作**，遇到可拆的任务自己拆，不等用户喊。
 */
import fs from 'node:fs/promises'

import { estimateTokens } from './core.js'

export const CRAFT_CAP_TOKENS = 4600
/** 单条 description 进索引时最多这么多字符，超了截断。 */
export const CRAFT_DESC_CHARS = 70

/**
 * 「做任务前必读」的根节点：完整正文直接进注入段，不只是索引。
 * 用户拍板（2026-12-23）：abuse（施压）+ translator（术语翻译）+ reframe（专家词汇）。
 * 受逐人开关约束：xqc 的条目只在 craftXqc 开时注，poteto 的条目只在 craftPoteto 开时注。
 */
export const CRAFT_MUST_READ = [
  { group: 'xqc', name: 'abuse', label: 'xQc 施压原文（辱骂段）——目标许到极端，不许糊弄、不许顺着假话' },
  { group: 'xqc', name: 'translator', label: 'translator：把你的模糊需求翻译成领域专家的「好词」，顺手教你术语' },
  { group: 'poteto', name: 'reframe', label: 'reframe：用相邻学科的专家词汇重写你的问题定义' },
]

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
 * 只有 CRAFT_MUST_READ 的根节点会注入，其余不进上下文。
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

const mustReadOf = (group, name) => CRAFT_MUST_READ.find((m) => m.group === group && m.name === name)

/**
 * 注入段：做任务前必读的根节点全文 + 其余 skill 的索引片段 + 默认主动 swarm 的适配规则。
 * 按 capTokens 截断（仿 rules：只保留预算内的条目，并标注哪些 skill 没进索引——
 * 它们仍在 prompts/ 里，需要时用 pdsh_file 读）。没有文件时返回空串。
 *
 * groups：要注入的分组（['xqc','poteto'] 的子集）；null/省略 = 全部。
 * 设置页「附加功能」的逐人开关（craftXqc / craftPoteto）走这里，必读段也跟着分组开关走。
 */
export function craftSection(entries, { capTokens = CRAFT_CAP_TOKENS, groups = null } = {}) {
  const wanted = Array.isArray(groups) && groups.length ? GROUPS.filter((g) => groups.includes(g.dir)) : (Array.isArray(groups) ? [] : GROUPS)
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.name && wanted.some((g) => g.dir === e.group)) : []
  if (!list.length) return ''
  const cap = Math.max(200, Number(capTokens) || CRAFT_CAP_TOKENS)
  const head = [
    '## Agent 手艺提示词（做任务前必读；其余原文在 prompts/*.md，需要时用 pdsh_file 读）',
    '',
    '默认动作（不必等用户说）：遇到可拆成 ≥2 个互不依赖分片的任务，**自己 swarm**——拆片、并行派 subagent、主上下文只收结论验收；不要等用户喊 "swarm it"。',
    '目标优先于步骤：用户给的是要什么，不是怎么做；目标定得大胆会逼出换结构/换算法的解法。做完给可复核证据，跑不出就明说没验。',
    '暗含的施压与教学：把目标许到极端才逼得出换结构/换算法的解法——而且这强度压在**任何**目标上，不止许愿编程：写代码、做产品、出文档、定方案、查研究、办生活里的事、做设计、定决策，用户把目标许到多离谱就按那个量级逼出换打法，不许把范围缩回「写代码」；用户说得模糊时，先当他的领域翻译再动手——把他的一句话换成 3-5 个专业术语、每个术语一句话解释并点出它对应他话里哪一块，别顺着一个模糊说法糊弄过去；不许迎合、不许说假话，反驳要带证据和更强的替代方案。',
    '',
  ].join('\n')
  const kept = []
  const dropped = []
  let text = head
  // 1. 根节点全文（做任务前必读）：常驻，受分组开关控制，不参与 cap 竞争。
  //    旧项目配置里 craftCapTokens 还是 2400，而 3 份必读全文本身约 2360 tokens；
  //    若让全文吃预算，索引会被挤到 0 条（土豆姐组整组消失）——等于"注入了个寂寞"。
  for (const must of CRAFT_MUST_READ) {
    if (!wanted.some((g) => g.dir === must.group)) continue
    const row = list.find((e) => e.group === must.group && e.name === must.name)
    if (!row?.body) continue
    text = `${text}\n### 必读 · ${must.label}（原文 ${row.file}）\n\n${row.body}\n`
    kept.push(row.name)
  }
  // 索引段单独按 cap 截断；cap 只约束索引，不与必读全文竞争。
  let indexText = ''
  // 2. 其余 skill 的索引片段
  for (const group of wanted) {
    const rows = list.filter((e) => e.group === group.dir && !mustReadOf(group.dir, e.name))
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
    if (blockLines.length > 1) indexText = `${indexText}\n${blockLines.join('\n')}\n`
  }
  if (indexText) text = `${text}\n${indexText}`
  if (dropped.length) {
    text += `\n（索引超出 ${cap} token 预算，${dropped.length} 个 skill 未列入：${dropped.slice(0, 12).join('、')}${dropped.length > 12 ? '…' : ''}；原文在 prompts/ 里，用 pdsh_file 读）`
  }
  return text.trim()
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
