/**
 * 技能层：加载与创建 codex / dsh / SMS 三种格式的技能包。
 *
 * 三处落盘位置（都能用 opendir 读、不需要启动任何服务）：
 *   codex → <home>/.codex/skills/<name>/SKILL.md   格式：name/description/argument-hint/user-invocable/allowed-tools
 *   dsh   → <home>/.dsh/skills/<name>/SKILL.md     格式：name/description（宿主在会话开始时扫描）
 *   sms   → <SMS_HOME>/skills/<name>/              格式：SKILL.md(frontmatter name/version/description/license/metadata/scope)
 *          + README/agent/asset/dependence/branch/references/resistance/planned_tasks/update/CHANGELOG/LICENSE
 *          （SMS 的 convert_skills.py 拿这个目录转原子服务；实体 info.json 与 QID 由它生成，这里不复刻）
 *
 * 诚实边界：宿主（DSH）在会话开始时扫描 ~/.dsh/skills；插件写进去的文件要下个会话才出现在技能目录里。
 * pdsh 自己能「加载」是指按需读取任意一处的 SKILL.md 正文，不依赖宿主扫描。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

export const SKILL_TARGETS = ['codex', 'dsh', 'sms']
export const DEFAULT_LICENSE = 'MIT'

/** 技能名只许 kebab-case：它是目录名，也是 frontmatter 的 name。 */
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

export function isValidSkillName(name) {
  return NAME_RE.test(String(name ?? ''))
}

/** 三种目标的根目录。smsHome 由调用方解析（env SMS_HOME 或 %LOCALAPPDATA%/SMS）。 */
export function skillsRoot(target, { home, smsHome } = {}) {
  const kind = String(target ?? 'codex')
  if (kind === 'codex') return path.join(String(home ?? ''), '.codex', 'skills')
  if (kind === 'dsh') return path.join(String(home ?? ''), '.dsh', 'skills')
  if (kind === 'sms') return path.join(String(smsHome ?? ''), 'skills')
  throw new Error(`unknown skill target: ${kind}`)
}

// ------------------------------------------------------------------ frontmatter

/**
 * 解析 frontmatter（够用就好，不是完整 YAML）：
 * 标量、行内数组 [a, b]、折叠块 >、字面块 |、以及一层的嵌套键。
 */
export function parseFrontmatter(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { ok: false, data: {}, body: source, reason: 'no-frontmatter' }
  const data = {}
  const lines = match[1].split(/\r?\n/)
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim() || /^\s*#/.test(line)) { index += 1; continue }
    const top = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!top) { index += 1; continue }
    const key = top[1]
    const rest = top[2].trim()
    index += 1
    if (rest === '>' || rest === '|' || rest === '>-' || rest === '|-') {
      const folded = rest.startsWith('>')
      const block = []
      while (index < lines.length && (/^\s+/.test(lines[index]) || !lines[index].trim())) { block.push(lines[index].trim()); index += 1 }
      data[key] = folded ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim()
      continue
    }
    if (rest === '') {
      // 一层嵌套（如 metadata: / permissions:）
      const nested = {}
      while (index < lines.length && /^\s+/.test(lines[index])) {
        const child = lines[index].trim().match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
        if (child) nested[child[1]] = unquote(child[2].trim())
        index += 1
      }
      data[key] = Object.keys(nested).length ? nested : ''
      continue
    }
    data[key] = unquote(rest)
  }
  return { ok: true, data, body: match[2] ?? '' }
}

function unquote(value) {
  const text = String(value ?? '').trim()
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map((part) => unquote(part.replace(/^['"]|['"]$/g, '').trim())).filter((part) => part !== '')
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text.slice(1, -1)
  return text
}

const quote = (value) => {
  const text = String(value ?? '')
  return /^[\w\u4e00-\u9fff\-.,/ ()]+$/.test(text) ? text : JSON.stringify(text)
}

/** 按目标格式渲染 frontmatter。只写该格式真正认识的键，不塞垃圾字段。 */
export function renderFrontmatter(target, meta = {}) {
  const m = meta ?? {}
  const list = (value) => (Array.isArray(value) ? `[${value.map((item) => String(item)).join(', ')}]` : null)
  const lines = ['---']
  lines.push(`name: ${quote(m.name ?? '')}`)
  const description = String(m.description ?? '').replace(/\s+/g, ' ').trim()
  if (description.length > 120) {
    lines.push('description: >-')
    for (const chunk of wrap(description, 100)) lines.push(`  ${chunk}`)
  } else {
    lines.push(`description: ${quote(description)}`)
  }
  if (target === 'codex') {
    if (m.argumentHint) lines.push(`argument-hint: ${quote(m.argumentHint)}`)
    lines.push(`user-invocable: ${m.userInvocable === false ? 'false' : 'true'}`)
    const tools = list(m.allowedTools)
    if (tools) lines.push(`allowed-tools: ${tools}`)
  } else if (target === 'sms') {
    lines.push(`version: ${quote(m.version ?? '0.1.0')}`)
    lines.push(`license: ${quote(m.license ?? DEFAULT_LICENSE)}`)
    lines.push('metadata:')
    lines.push(`  category: ${quote(m.category ?? 'development')}`)
    const scope = String(m.scope ?? '').replace(/\s+/g, ' ').trim()
    if (scope) { lines.push('scope: >-'); for (const chunk of wrap(scope, 100)) lines.push(`  ${chunk}`) }
  } else {
    if (m.whenToUse) lines.push(`whenToUse: ${quote(m.whenToUse)}`)
    const tags = list(m.tags)
    if (tags) lines.push(`tags: ${tags}`)
  }
  lines.push('---')
  return lines.join('\n')
}

function wrap(text, width) {
  const words = String(text).split(/\s+/).filter(Boolean)
  const out = []
  let line = ''
  for (const word of words) {
    if (line && (line.length + 1 + word.length) > width) { out.push(line); line = word }
    else line = line ? `${line} ${word}` : word
  }
  if (line) out.push(line)
  return out.length ? out : ['']
}

// ------------------------------------------------------------------ 读写

/** 列一个技能根下的所有技能（每个子目录里要有 SKILL.md）。 */
export async function listSkills(root) {
  const dir = String(root ?? '')
  const names = await fs.readdir(dir).catch(() => [])
  const out = []
  for (const name of names.sort()) {
    const file = path.join(dir, name, 'SKILL.md')
    const text = await fs.readFile(file, 'utf8').catch(() => null)
    if (text === null) continue
    const parsed = parseFrontmatter(text)
    out.push({
      name: String(parsed.data.name ?? name),
      dir: name,
      description: String(parsed.data.description ?? ''),
      version: parsed.data.version ? String(parsed.data.version) : null,
      path: file,
      bytes: Buffer.byteLength(text, 'utf8'),
      format: parsed.ok ? 'frontmatter' : 'plain',
    })
  }
  return out
}

/** 读一个技能：正文 + frontmatter 数据。 */
export async function readSkill(root, name) {
  if (!isValidSkillName(name)) return { ok: false, reason: 'bad-name' }
  const file = path.join(String(root ?? ''), name, 'SKILL.md')
  const text = await fs.readFile(file, 'utf8').catch(() => null)
  if (text === null) return { ok: false, reason: 'not-found', path: file }
  const parsed = parseFrontmatter(text)
  return { ok: true, name, path: file, bytes: Buffer.byteLength(text, 'utf8'), data: parsed.data, body: parsed.body, text }
}

/** 写技能：同名文件先备份，再按目标格式拼 frontmatter + 正文。 */
export async function writeSkill(root, {
  name,
  description = '',
  body = '',
  target = 'codex',
  meta = {},
  files = null,
  now = new Date(),
} = {}) {
  if (!isValidSkillName(name)) return { ok: false, reason: 'bad-name', hint: 'kebab-case：小写字母/数字/连字符，最长 64' }
  const dir = path.join(String(root ?? ''), name)
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'SKILL.md')
  const previous = await fs.readFile(file, 'utf8').catch(() => null)
  let backup = null
  if (previous !== null) {
    backup = `${file}.bak-${now.getTime()}`
    await fs.writeFile(backup, previous, 'utf8')
  }
  const header = renderFrontmatter(target, { name, description, ...(meta ?? {}) })
  const text = `${header}\n\n${String(body ?? '').replace(/^\s+/, '').trimEnd()}\n`
  await fs.writeFile(file, text, 'utf8')
  const written = [path.relative(String(root ?? ''), file)]
  for (const [rel, content] of Object.entries(files ?? {})) {
    const targetFile = path.join(dir, rel)
    await fs.mkdir(path.dirname(targetFile), { recursive: true })
    await fs.writeFile(targetFile, String(content ?? ''), 'utf8')
    written.push(path.relative(String(root ?? ''), targetFile))
  }
  return { ok: true, name, dir, file, backup, written }
}

/**
 * SMS 技能包骨架：SMS 的 convert_skills.py 拿这个目录转原子服务。
 * 只生成「能被人和转换器读懂」的最小骨架：不缺件、也不编造业务内容。
 */
export function smsSkeleton(name, description, meta = {}) {
  const m = meta ?? {}
  const desc = String(description ?? '').replace(/\s+/g, ' ').trim()
  const license = String(m.license ?? DEFAULT_LICENSE)
  const version = String(m.version ?? '0.1.0')
  const one = '使用 ' + name + ' skill 来完成用户请求。'
  const files = {}
  files['README.md'] = [
    '# ' + name,
    '',
    desc,
    '',
    '## 结构（SMS 技能包标准目录）',
    '',
    '- `SKILL.md`：入口（YAML frontmatter，可直接注入 agent）。',
    '- `agent/`：四格式提示词（CLAUDE.md / .cursorrules / instructions.md / agent_prompt.md）。',
    '- `branch/`：流程分支库；`scripts/`：脚本库；`asset/`：技能包资产。',
    '- `dependence/`：依赖清单 + `deps.json`（每条必附 source_url）。',
    '- `references/`：知识库；`resistance/`：约束库/兜底。',
    '- `planned_tasks/`：计划任务声明（一任务一文件）；`update/`：自更新接口。',
    '- `CHANGELOG.md` / `LICENSE`：版本记录与许可。',
    '',
    '> 本骨架由 PowerDSH 生成：SMS 侧用 `python tools/convert_skills.py --apply` 转成原子服务；实体 info.json 与 QID 由 SMS 自己生成。',
    '',
  ].join('\n')
  files['agent/CLAUDE.md'] = one + '\n'
  files['agent/instructions.md'] = one + '\n'
  files['agent/agent_prompt.md'] = one + '\n'
  files['agent/.cursorrules'] = one + '\n'
  files['asset/README.md'] = '# 资产\n\n本技能包的资产放在这里（模板、数据、素材）。\n'
  files['branch/branch.md'] = '# 分支库\n\n- 主干：[流程](流程/流程.md)\n'
  files['scripts/scripts.md'] = '# 脚本库\n\n脚本用英文名；禁止裸 except、print 调试残留、超长行。\n'
  files['dependence/dependence.md'] = '# 依赖清单\n\n每条依赖必附原始链接（GitHub/GitLab/官方发布页），写入 deps.json。\n'
  files['dependence/deps.json'] = JSON.stringify({ deps: [] }, null, 2) + '\n'
  files['references/references.md'] = '# 知识库\n\n放文档、素材、流程图、信用评级。\n'
  files['resistance/resistance.md'] = '# 约束库\n\n红线与降级策略。不得静默写盘；不得删除本目录。\n'
  files['planned_tasks/README.md'] = '# 计划任务\n\n一任务一文件 pt-<skill>-<slug>.json；status 为 pending/running/done/paused/failed。\n'
  files['planned_tasks/template.json'] = JSON.stringify({
    id: 'pt-' + name + '-example',
    skill: name,
    slug: 'example',
    status: 'pending',
    created_at: null,
    due_at: null,
    note: '',
  }, null, 2) + '\n'
  files['update/update.md'] = '# 自更新接口\n\nreport / compare / release / clean —— 本体唯一写盘通道。\n'
  files['CHANGELOG.md'] = '# 变更日志\n\n## ' + version + '\n\n- 初始化技能包骨架（PowerDSH 生成）。\n'
  files['LICENSE'] = [
    license + ' License',
    '',
    'Copyright (c) ' + new Date().getFullYear() + ' ' + name,
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to deal',
    'in the Software without restriction, including without limitation the rights',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    '',
    'The above copyright notice and this permission notice shall be included in all',
    'copies or substantial portions of the Software.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.',
    '',
  ].join('\n')
  return files
}

// ------------------------------------------------------------------ 格式转换

/** 每个格式认识的 frontmatter 键（convert 用它决定哪些留下、哪些要丢）。 */
export const TARGET_KEYS = {
  codex: ['name', 'description', 'argument-hint', 'user-invocable', 'allowed-tools'],
  dsh: ['name', 'description', 'whenToUse', 'tags'],
  sms: ['name', 'version', 'description', 'license', 'metadata', 'scope'],
}

/**
 * 把一份 frontmatter 翻译成目标格式的 meta，并如实报告留下的/丢掉的键。
 * 不编造：源里没有的字段就不写。
 */
export function convertMeta(fromTarget, toTarget, data = {}) {
  const source = data ?? {}
  const from = TARGET_KEYS[fromTarget] ?? []
  const to = TARGET_KEYS[toTarget] ?? []
  const meta = {}
  const tags = Array.isArray(source.tags) ? source.tags : null
  if (toTarget === 'dsh') {
    if (source.whenToUse) meta.whenToUse = String(source.whenToUse)
    if (tags && tags.length) meta.tags = tags.map((tag) => String(tag))
  } else if (toTarget === 'codex') {
    const hint = source['argument-hint']
    if (hint) meta.argumentHint = String(hint)
    const invocable = source['user-invocable']
    if (invocable === 'false') meta.userInvocable = false
    const allowed = source['allowed-tools']
    if (Array.isArray(allowed) && allowed.length) meta.allowedTools = allowed.map((tool) => String(tool))
  } else if (toTarget === 'sms') {
    meta.version = source.version ? String(source.version) : '0.1.0'
    meta.license = source.license ? String(source.license) : DEFAULT_LICENSE
    meta.category = source.metadata && typeof source.metadata === 'object' ? source.metadata.category : undefined
    // codex 的 argument-hint 在 SMS 里没有对应键：塞进 scope 会改变语义，所以只报告丢弃。
    if (source.scope) meta.scope = String(source.scope)
  }
  // 源格式里有、目标格式里没有的键：只报告，不硬塞。
  const carried = [...from, ...to].filter((key, index, arr) => arr.indexOf(key) === index)
  const kept = carried.filter((key) => Object.prototype.hasOwnProperty.call(source, key) && (key === 'name' || key === 'description' || to.includes(key)))
  const dropped = carried.filter((key) => Object.prototype.hasOwnProperty.call(source, key) && !kept.includes(key))
  return { meta, kept, dropped }
}

/**
 * codex ⇄ dsh ⇄ sms 转换：正文原样搬，frontmatter 按目标格式重写。
 * 落盘前同样备份同名文件（writeSkill 负责）。
 */
export async function convertSkill({
  fromRoot,
  toRoot,
  name,
  fromTarget = 'codex',
  toTarget = 'dsh',
  description = null,
  body = null,
  files = null,
  now = new Date(),
} = {}) {
  if (!TARGET_KEYS[fromTarget]) return { ok: false, reason: 'bad-from-target', hint: 'codex | dsh | sms' }
  if (!TARGET_KEYS[toTarget]) return { ok: false, reason: 'bad-to-target', hint: 'codex | dsh | sms' }
  const found = await readSkill(fromRoot, name)
  if (!found.ok) return { ok: false, reason: found.reason, from: found.path }
  const { meta, kept, dropped } = convertMeta(fromTarget, toTarget, found.data)
  const saved = await writeSkill(toRoot, {
    name,
    description: description ?? String(found.data.description ?? ''),
    body: body ?? found.body,
    target: toTarget,
    meta,
    files: toTarget === 'sms' ? (files ?? smsSkeleton(name, description ?? found.data.description, meta)) : files,
    now,
  })
  return { ok: saved.ok, from: { target: fromTarget, path: found.path }, to: { target: toTarget, path: saved.file }, meta, kept, dropped, backup: saved.backup, written: saved.written }
}