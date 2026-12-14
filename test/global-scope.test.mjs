import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { GLOBAL_SCOPE, configPath, isGlobalScope, loadConfig, nodesDir, pdshDir, scopeRoot } from '../host/core.js'
import { buildIndex, loadIndex, readNode, search, writeNode } from '../host/memory.js'
import { droppedRules, loadRules, ruleSources, rulesSection } from '../host/rules.js'
import { listModes, readMode } from '../host/prompt.js'
import { listWorkflows, readWorkflow, workflowIndexSection } from '../host/workflows.js'

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-global-'))

test('全局作用域把路径派生到 ~/.dsh/powerdsh，而不是项目里', () => {
  assert.equal(isGlobalScope(GLOBAL_SCOPE), true)
  assert.equal(isGlobalScope('C:/repo'), false)
  const dir = pdshDir(GLOBAL_SCOPE)
  assert.match(dir, /powerdsh$/)
  assert.equal(path.dirname(dir), path.dirname(path.join(os.homedir(), '.dsh', 'powerdsh')))
  assert.equal(nodesDir(GLOBAL_SCOPE), path.join(dir, 'nodes'))
  assert.equal(configPath(GLOBAL_SCOPE), path.join(dir, 'config.json'))
  // 项目根照旧落在 <root>/.pdsh
  assert.equal(pdshDir('C:/repo'), path.join('C:/repo', '.pdsh'))
})

test('scopeRoot：global 走哨兵，project 走会话根', () => {
  assert.equal(scopeRoot('global', 'C:/repo'), GLOBAL_SCOPE)
  assert.equal(scopeRoot('GLOBAL', 'C:/repo'), GLOBAL_SCOPE)
  assert.equal(scopeRoot('project', 'C:/repo'), 'C:/repo')
  assert.equal(scopeRoot(undefined, 'C:/repo'), 'C:/repo')
})

test('全局作用域的配置永远算启用：没有「项目授权」这回事', async () => {
  const home = await tmp()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const fresh = await loadConfig(GLOBAL_SCOPE)
    assert.equal(fresh.enabled, true, '没有配置文件时默认启用')
    // 显式关掉才关
    await fs.mkdir(path.dirname(configPath(GLOBAL_SCOPE)), { recursive: true })
    await fs.writeFile(configPath(GLOBAL_SCOPE), JSON.stringify({ enabled: false }))
    assert.equal((await loadConfig(GLOBAL_SCOPE)).enabled, false)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('全局记忆与项目记忆用同一套节点格式，根不同', async () => {
  const home = await tmp()
  const project = await tmp()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const globalNode = await writeNode(GLOBAL_SCOPE, { title: '全局经验', summary: 'pwsh 编码', body: '中文要 UTF-16LE', tags: ['shell'] }, 'global')
    const projectNode = await writeNode(project, { title: '项目经验', summary: '这个仓库', body: '只在仓库里成立' }, 't1')
    assert.notEqual(globalNode.id, projectNode.id)

    // 全局节点落在 ~/.dsh/powerdsh/nodes，项目节点落在 <root>/.pdsh/nodes
    assert.match(globalNode.file, /^\.pdsh\/nodes\//)
    const globalFile = path.join(nodesDir(GLOBAL_SCOPE), `${globalNode.id}.md`)
    assert.match(globalFile, /powerdsh[\\/]nodes/)
    assert.ok(await fs.stat(globalFile), '全局节点文件存在')
    assert.equal(await fs.stat(path.join(project, '.pdsh', 'nodes', `${globalNode.id}.md`)).catch(() => null), null, '全局节点不在项目里')

    await buildIndex(GLOBAL_SCOPE)
    // 检索走索引（标题/摘要/标签），正文不进索引——这一点全局与项目一致。
    const globalHits = await search(GLOBAL_SCOPE, 'shell', 5)
    assert.ok(globalHits.some((hit) => hit.id === globalNode.id), '全局检索命中标签')
    const projectHits = await search(project, 'shell', 5)
    assert.equal(projectHits.length, 0, '项目检索看不到全局节点（作用域不串）')

    const read = await readNode(GLOBAL_SCOPE, globalNode.id)
    assert.match(read.body, /UTF-16LE/)
    assert.equal((await loadIndex(GLOBAL_SCOPE)).length, 1)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await fs.rm(home, { recursive: true, force: true })
    await fs.rm(project, { recursive: true, force: true })
  }
})

test('规则目录：全局 → 项目 → 模式，按文件名确定性排序', async () => {
  const home = await tmp()
  const project = await tmp()
  try {
    await fs.mkdir(path.join(home, 'powerdsh', 'rules'), { recursive: true })
    await fs.writeFile(path.join(home, 'powerdsh', 'rules', 'b-global.md'), '全局 B\n')
    await fs.writeFile(path.join(home, 'powerdsh', 'rules', 'a-global.md'), '全局 A\n')
    await fs.mkdir(path.join(project, '.pdsh', 'rules'), { recursive: true })
    await fs.writeFile(path.join(project, '.pdsh', 'rules', 'c-project.md'), '项目 C\n')
    await fs.writeFile(path.join(project, '.pdsh', 'rules.md'), '老的单文件规则\n')
    await fs.mkdir(path.join(project, '.pdsh', 'modes', 'dev', 'rules'), { recursive: true })
    await fs.writeFile(path.join(project, '.pdsh', 'modes', 'dev', 'rules', 'd-mode.md'), '模式 D\n')
    await fs.mkdir(path.join(project, '.pdsh', 'rules-dev'), { recursive: true })
    await fs.writeFile(path.join(project, '.pdsh', 'rules-dev', 'e-kilo.md'), 'Kilo 命名 E\n')

    const sources = await ruleSources(project, { home, mode: 'dev' })
    const labels = sources.map((source) => path.basename(source.file))
    assert.deepEqual(labels, ['a-global.md', 'b-global.md', 'c-project.md', 'rules.md', 'd-mode.md', 'e-kilo.md'])

    const merged = await loadRules(project, { home, mode: 'dev', capTokens: 5000 })
    assert.equal(merged.ok, true)
    assert.match(merged.text, /全局 A[\s\S]*全局 B[\s\S]*项目 C[\s\S]*老的单文件规则[\s\S]*模式 D[\s\S]*Kilo 命名 E/, '顺序：全局 → 项目 → 老文件 → 模式')
    assert.equal(merged.truncated, false)

    // 不带模式时没有模式级规则
    const withoutMode = await loadRules(project, { home, capTokens: 5000 })
    assert.doesNotMatch(withoutMode.text, /模式 D/)
    assert.doesNotMatch(withoutMode.text, /Kilo 命名 E/)

    // 预算不够时截断并标注（下限 100 token，所以塞一段超长的规则）
    await fs.writeFile(path.join(project, '.pdsh', 'rules', 'z-long.md'), '这是一条很长很长的规则。\n'.repeat(200))
    const tight = await loadRules(project, { home, capTokens: 100 })
    assert.equal(tight.truncated, true)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
    await fs.rm(project, { recursive: true, force: true })
  }
})

test('被预算挤掉的规则要点名，不能悄悄消失', async () => {
  const home = await tmp()
  const project = await tmp()
  try {
    // 全局规则先入队，项目规则排在后面：预算只够前者时，后者必须被点名。
    await fs.mkdir(path.join(home, 'powerdsh', 'rules'), { recursive: true })
    await fs.writeFile(path.join(home, 'powerdsh', 'rules', 'a-global.md'), '全局规则一行。\n')
    await fs.mkdir(path.join(project, '.pdsh', 'rules'), { recursive: true })
    const longRule = '这条规矩很重要，必须进注入，否则等于不存在。\n'.repeat(40)
    await fs.writeFile(path.join(project, '.pdsh', 'rules', 'b-project.md'), longRule)

    // partial：标题进了、正文进了前几行。丢的行数必须报出来（重复行不能算成 0）。
    const tight = await loadRules(project, { home, capTokens: 100 })
    assert.equal(tight.truncated, true)
    const byLabel = Object.fromEntries(tight.budget.kept.map((entry) => [entry.label, entry]))
    assert.equal(byLabel['全局/a-global.md']?.status, 'full')
    assert.equal(byLabel['项目/b-project.md']?.status, 'partial', JSON.stringify(byLabel))
    assert.ok(byLabel['项目/b-project.md'].lines > 20, `要说清丢了多少行，实际 ${byLabel['项目/b-project.md'].lines}`)

    // dropped：预算连下一个块的标题都放不下。
    const tighter = await loadRules(project, { home, capTokens: 100, home: await (async () => {
      const dir = await tmp()
      await fs.mkdir(path.join(dir, 'powerdsh', 'rules'), { recursive: true })
      await fs.writeFile(path.join(dir, 'powerdsh', 'rules', 'a-global.md'), '全局规则一行。\n'.repeat(30))
      return dir
    })() })
    const droppedLabel = Object.fromEntries(tighter.budget.kept.map((entry) => [entry.label, entry]))
    assert.equal(droppedLabel['项目/b-project.md']?.status, 'dropped', JSON.stringify(droppedLabel))
    assert.match(rulesSection(tighter), /b-project\.md（整段未注入）/)

    // 尾注必须写出被挤掉的文件名与「不会约束我」这句话，否则人看不出规矩失效了。
    const section = rulesSection(tight)
    assert.match(section, /未进入注入的规则/)
    assert.match(section, /b-project\.md（还有 \d+ 行未注入）/)
    assert.match(section, /不会\*\*约束我/)

    // 预算够时没有任何 dropped，尾注也不出现。
    const roomy = await loadRules(project, { home, capTokens: 5000 })
    assert.deepEqual(droppedRules(roomy), [])
    assert.doesNotMatch(rulesSection(roomy), /未进入注入/)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
    await fs.rm(project, { recursive: true, force: true })
  }
})

test('规则目录为空时不占预算', async () => {
  const home = await tmp()
  const project = await tmp()
  try {
    const empty = await loadRules(project, { home })
    assert.equal(empty.ok, false)
    assert.equal(empty.text, '')
    assert.deepEqual(empty.files, [])
    assert.deepEqual(empty.budget.kept, [])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
    await fs.rm(project, { recursive: true, force: true })
  }
})

test('模式也分两级：全局模式可见，同名时项目覆盖', async () => {
  const home = await tmp()
  const project = await tmp()
  try {
    await fs.mkdir(path.join(home, 'powerdsh', 'modes'), { recursive: true })
    await fs.writeFile(path.join(home, 'powerdsh', 'modes', 'review.md'), '---\nname: 评审\ndescription: 全局评审模式\n---\n只看不改\n')
    await fs.mkdir(path.join(project, '.pdsh', 'modes'), { recursive: true })
    await fs.writeFile(path.join(project, '.pdsh', 'modes', 'dev.md'), '---\nname: 开发\ntools: run_code\n---\n写代码\n')
    await fs.writeFile(path.join(project, '.pdsh', 'modes', 'review.md'), '---\nname: 项目评审\ndescription: 项目自己的评审\n---\n按项目规矩评审\n')

    const list = await listModes(project, { home })
    const ids = list.map((mode) => mode.id)
    assert.deepEqual(ids, ['dev', 'review'])
    assert.equal(list.find((mode) => mode.id === 'dev').scope, 'project')
    const review = list.find((mode) => mode.id === 'review')
    assert.equal(review.scope, 'project', '同名时项目覆盖全局')
    assert.equal(review.name, '项目评审')

    const read = await readMode(project, 'review', { home })
    assert.equal(read.scope, 'project')
    assert.match(read.role, /按项目规矩评审/)

    const globalOnly = await readMode(project, 'missing', { home })
    assert.equal(globalOnly, null, '找不到就是找不到，不猜')

    // 全局作用域只列全局模式
    const globalList = await listModes(GLOBAL_SCOPE, { home })
    assert.deepEqual(globalList.map((mode) => mode.id), ['review'])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
    await fs.rm(project, { recursive: true, force: true })
  }
})

test('全局备份：备份目录与文件都落在 ~/.dsh/powerdsh 下', async () => {
  const home = await tmp()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { createBackup, listBackups } = await import('../host/backup.js')
    await writeNode(GLOBAL_SCOPE, { title: '全局经验', summary: '跨项目', body: '记住这条' }, 'global')
    const result = await createBackup(GLOBAL_SCOPE, { note: 'global smoke' })
    assert.equal(result.ok, true)
    assert.match(result.file, /powerdsh[\\/]backups[\\/]/)
    const list = await listBackups(GLOBAL_SCOPE, '')
    assert.ok(list.length >= 1, '全局备份能被列出来')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('工作流：项目覆盖全局，正文按需取，索引只有名字与一行说明', async () => {
  const home = await tmp()
  const project = await tmp()
  try {
    await fs.mkdir(path.join(home, 'powerdsh', 'workflows'), { recursive: true })
    await fs.writeFile(path.join(home, 'powerdsh', 'workflows', 'deploy.md'), '---\ndescription: 全局部署流程\n---\n1. 构建\n2. 发布\n')
    await fs.mkdir(path.join(project, '.pdsh', 'workflows'), { recursive: true })
    await fs.writeFile(path.join(project, '.pdsh', 'workflows', 'deploy.md'), '---\ndescription: 项目部署流程\n---\n1. 跑测试\n2. 构建\n')
    await fs.writeFile(path.join(project, '.pdsh', 'workflows', 'review.md'), '只写正文没有 frontmatter\n第二行\n')

    const list = await listWorkflows(project, { home })
    assert.deepEqual(list.map((entry) => entry.name), ['deploy', 'review'])
    const deploy = list.find((entry) => entry.name === 'deploy')
    assert.equal(deploy.scope, 'project', '同名时项目覆盖全局')
    assert.equal(deploy.description, '项目部署流程')

    const body = await readWorkflow(project, 'deploy', { home })
    assert.equal(body.ok, true)
    assert.match(body.body, /跑测试/)
    assert.doesNotMatch(body.body, /description:/, 'frontmatter 不进正文')

    // 没有 frontmatter 时用第一个非空行当说明
    const review = list.find((entry) => entry.name === 'review')
    assert.equal(review.description, '只写正文没有 frontmatter')

    const missing = await readWorkflow(project, 'nope', { home })
    assert.equal(missing.ok, false)
    assert.deepEqual(missing.available, ['deploy', 'review'])

    const index = workflowIndexSection(list)
    assert.match(index, /`\/deploy` — 项目部署流程/)
    assert.doesNotMatch(index, /跑测试/, '索引里不带正文')
    assert.equal(workflowIndexSection([]), '')
  } finally {
    await fs.rm(home, { recursive: true, force: true })
    await fs.rm(project, { recursive: true, force: true })
  }
})
