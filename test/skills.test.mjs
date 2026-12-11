import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  convertMeta,
  convertSkill,
  isValidSkillName,
  listSkills,
  parseFrontmatter,
  readSkill,
  renderFrontmatter,
  skillsRoot,
  smsSkeleton,
  writeSkill,
} from '../host/skills.js'

const tmpRoot = () => fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-skill-'))

test('技能名只认 kebab-case', () => {
  assert.equal(isValidSkillName('code-impact-search'), true)
  assert.equal(isValidSkillName('Bad_Name'), false)
  assert.equal(isValidSkillName('-lead'), false)
  assert.equal(isValidSkillName(''), false)
})

test('三个 target 的根目录映射', () => {
  assert.equal(skillsRoot('codex', { home: 'H' }), path.join('H', '.codex', 'skills'))
  assert.equal(skillsRoot('dsh', { home: 'H' }), path.join('H', '.dsh', 'skills'))
  assert.equal(skillsRoot('sms', { smsHome: 'S' }), path.join('S', 'skills'))
  assert.throws(() => skillsRoot('nope', { home: 'H' }), /unknown skill target/)
})

test('frontmatter：折叠块 / 行内数组 / 一层嵌套都能读回来', () => {
  const text = [
    '---',
    'name: demo',
    'description: >-',
    '  第一段说明 第二段说明',
    'allowed-tools: [Read, Bash]',
    'metadata:',
    '  category: development',
    '---',
    '',
    '# 正文',
  ].join('\n')
  const parsed = parseFrontmatter(text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.data.name, 'demo')
  assert.equal(parsed.data.description, '第一段说明 第二段说明')
  assert.deepEqual(parsed.data['allowed-tools'], ['Read', 'Bash'])
  assert.equal(parsed.data.metadata.category, 'development')
  assert.match(parsed.body, /# 正文/)
})

test('没有 frontmatter 时 ok:false，正文原样返回', () => {
  const parsed = parseFrontmatter('# 只有正文')
  assert.equal(parsed.ok, false)
  assert.equal(parsed.reason, 'no-frontmatter')
  assert.equal(parsed.body, '# 只有正文')
})

test('三种格式各自渲染自己认的键', () => {
  const codex = renderFrontmatter('codex', { name: 'a-b', description: 'd', allowedTools: ['Read'], argumentHint: '[x]' })
  // 方括号在 YAML 里是 flow sequence，必须加引号，否则读回来会被当成数组。
  assert.match(codex, /argument-hint: "\[x\]"/)
  assert.match(codex, /user-invocable: true/)
  assert.match(codex, /allowed-tools: \[Read\]/)
  assert.doesNotMatch(codex, /license:/)
  const sms = renderFrontmatter('sms', { name: 'a-b', description: 'd', version: '1.2.3', license: 'MIT', category: 'development' })
  assert.match(sms, /version: 1\.2\.3/)
  assert.match(sms, /license: MIT/)
  assert.match(sms, /metadata:/)
  assert.doesNotMatch(sms, /user-invocable/)
  const dsh = renderFrontmatter('dsh', { name: 'a-b', description: 'd', whenToUse: 'x', tags: ['t1', 't2'] })
  assert.match(dsh, /whenToUse: x/)
  assert.match(dsh, /tags: \[t1, t2\]/)
})

test('写→读往返：frontmatter 与正文都回得来', async () => {
  const root = await tmpRoot()
  const saved = await writeSkill(root, {
    name: 'demo-skill',
    description: '演示技能',
    body: '# demo-skill\n\n正文内容。',
    target: 'codex',
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.backup, null, '首次写入没有备份')
  const found = await readSkill(root, 'demo-skill')
  assert.equal(found.ok, true)
  assert.equal(found.data.name, 'demo-skill')
  assert.equal(found.data.description, '演示技能')
  assert.match(found.body, /正文内容/)
})

test('同名覆盖会先备份旧文件', async () => {
  const root = await tmpRoot()
  await writeSkill(root, { name: 'demo', description: 'v1', body: 'x', target: 'codex' })
  const again = await writeSkill(root, { name: 'demo', description: 'v2', body: 'y', target: 'codex' })
  assert.ok(again.backup, '覆盖要留备份')
  const backupText = await fs.readFile(again.backup, 'utf8')
  assert.match(backupText, /v1/)
  const found = await readSkill(root, 'demo')
  assert.equal(found.data.description, 'v2')
})

test('非法技能名被拒，且不落盘', async () => {
  const root = await tmpRoot()
  const saved = await writeSkill(root, { name: 'Bad Name', description: 'x', target: 'codex' })
  assert.equal(saved.ok, false)
  assert.equal(saved.reason, 'bad-name')
  assert.deepEqual(await fs.readdir(root), [])
})

test('listSkills 只认带 SKILL.md 的子目录', async () => {
  const root = await tmpRoot()
  await writeSkill(root, { name: 'one', description: '第一个', target: 'codex' })
  await writeSkill(root, { name: 'two', description: '第二个', target: 'codex' })
  await fs.mkdir(path.join(root, 'empty-dir'))
  const list = await listSkills(root)
  assert.deepEqual(list.map((row) => row.name).sort(), ['one', 'two'])
  assert.equal(list[0].format, 'frontmatter')
  assert.ok(list[0].bytes > 0)
})

test('SMS 技能包骨架：17 个文件，必含件齐、JSON 可解析', () => {
  const files = smsSkeleton('demo-skill', '演示技能包', { version: '0.2.0', license: 'MIT' })
  const names = Object.keys(files)
  for (const required of [
    'README.md',
    'agent/CLAUDE.md',
    'agent/instructions.md',
    'agent/agent_prompt.md',
    'agent/.cursorrules',
    'asset/README.md',
    'branch/branch.md',
    'scripts/scripts.md',
    'dependence/dependence.md',
    'dependence/deps.json',
    'references/references.md',
    'resistance/resistance.md',
    'planned_tasks/README.md',
    'planned_tasks/template.json',
    'update/update.md',
    'CHANGELOG.md',
    'LICENSE',
  ]) {
    assert.ok(names.includes(required), `缺少 ${required}`)
  }
  assert.equal(names.length, 17)
  assert.deepEqual(Object.keys(JSON.parse(files['dependence/deps.json'])), ['deps'])
  const plan = JSON.parse(files['planned_tasks/template.json'])
  assert.equal(plan.skill, 'demo-skill')
  assert.equal(plan.status, 'pending')
  assert.match(files['LICENSE'], /MIT License/)
})

test('sms target 落盘：SKILL.md 写了 SMS 格式 frontmatter，骨架文件同时写出', async () => {
  const root = await tmpRoot()
  const files = smsSkeleton('demo-skill', '演示技能包')
  const saved = await writeSkill(root, {
    name: 'demo-skill',
    description: '演示技能包',
    body: '# demo-skill',
    target: 'sms',
    files,
    meta: { version: '0.2.0' },
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.written.length, 18, '1 个 SKILL.md + 17 个骨架文件')
  const header = await fs.readFile(path.join(root, 'demo-skill', 'SKILL.md'), 'utf8')
  assert.match(header, /version: 0\.2\.0/)
  assert.match(header, /metadata:/)
  await fs.access(path.join(root, 'demo-skill', 'planned_tasks', 'template.json'))
})

test('convertMeta：codex → dsh 只带 dsh 认识的键，其余如实报告丢弃', () => {
  const data = {
    name: 'demo',
    description: '演示',
    'argument-hint': '[file]',
    'user-invocable': 'true',
    'allowed-tools': ['Read', 'Bash'],
    whenToUse: '需要演示时',
    tags: ['demo'],
  }
  const result = convertMeta('codex', 'dsh', data)
  assert.equal(result.meta.whenToUse, '需要演示时')
  assert.deepEqual(result.meta.tags, ['demo'])
  assert.ok(result.dropped.includes('argument-hint'))
  assert.ok(result.dropped.includes('allowed-tools'))
  assert.ok(!('argumentHint' in result.meta))
})

test('convertMeta：dsh → codex 把 argumentHint/allowedTools 落到 codex 键名', () => {
  const result = convertMeta('dsh', 'codex', { name: 'demo', description: 'd', 'argument-hint': 'x', 'allowed-tools': ['Read'] })
  assert.equal(result.meta.argumentHint, 'x')
  assert.deepEqual(result.meta.allowedTools, ['Read'])
})

test('convertSkill：正文原样搬，frontmatter 换格式，源文件不动', async () => {
  const from = await tmpRoot()
  const to = await tmpRoot()
  await writeSkill(from, {
    name: 'demo-conv',
    description: '可转换技能',
    body: '# demo-conv\n\n正文保持原样。',
    target: 'codex',
    meta: { argumentHint: '[x]', allowedTools: ['Read'] },
  })
  const before = await fs.readFile(path.join(from, 'demo-conv', 'SKILL.md'), 'utf8')
  const result = await convertSkill({ fromRoot: from, toRoot: to, name: 'demo-conv', fromTarget: 'codex', toTarget: 'dsh' })
  assert.equal(result.ok, true)
  assert.equal(result.from.target, 'codex')
  assert.equal(result.to.target, 'dsh')
  assert.ok(result.dropped.includes('argument-hint'))
  const after = await fs.readFile(path.join(from, 'demo-conv', 'SKILL.md'), 'utf8')
  assert.equal(after, before, '源文件不该被改')
  const converted = await readSkill(to, 'demo-conv')
  assert.equal(converted.data.description, '可转换技能')
  assert.match(converted.body, /正文保持原样/)
  assert.doesNotMatch(await fs.readFile(path.join(to, 'demo-conv', 'SKILL.md'), 'utf8'), /argument-hint/)
})

test('convertSkill：转成 sms 时连骨架一起生成；源不存在时 not-found', async () => {
  const from = await tmpRoot()
  const to = await tmpRoot()
  await writeSkill(from, { name: 'demo-sms', description: '转成 SMS', body: '# x', target: 'dsh' })
  const result = await convertSkill({ fromRoot: from, toRoot: to, name: 'demo-sms', fromTarget: 'dsh', toTarget: 'sms' })
  assert.equal(result.ok, true)
  assert.ok(result.written.length >= 17)
  const header = await fs.readFile(path.join(to, 'demo-sms', 'SKILL.md'), 'utf8')
  assert.match(header, /version: 0\.1\.0/)
  const missing = await convertSkill({ fromRoot: from, toRoot: to, name: 'nope', fromTarget: 'dsh', toTarget: 'codex' })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'not-found')
})