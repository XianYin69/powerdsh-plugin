#!/usr/bin/env node
/**
 * README acceptance: every documented claim gets either an execution or a
 * mechanical diff against the code.
 *
 *   node scripts/accept-readme.mjs                     # sandbox only (default)
 *   node scripts/accept-readme.mjs --live http://127.0.0.1:55204
 *   node scripts/accept-readme.mjs --live <url> --project <git repo root>
 *   node scripts/accept-readme.mjs --help
 *
 * The sandbox half never touches real state: it works in throwaway repositories
 * and points DSH_HOME at a temp directory, so the user's project registry and
 * per-session switches are untouched. The live half is read-only against the
 * user's existing projects and only creates a task when --project is given.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const here = new URL('.', import.meta.url)
const root = path.resolve(fileURLToPath(here), '..')
const args = process.argv.slice(2)

function fileURLToPath(url) {
  return decodeURIComponent(url.pathname.replace(/^\/([A-Za-z]:)/, '$1'))
}

const USAGE = `用法: node scripts/accept-readme.mjs [--live <baseUrl> [--project <repo root>]] [--help]

  (无参数)          只跑沙箱部分：临时 git 仓库 + 临时 DSH_HOME，约 5 秒
  --live <baseUrl>  另外验证正在运行的 DSH 主机，例如 http://127.0.0.1:55204
  --project <root>  给活体部分一个已授权的项目，跑一轮真实 task.start/task.done
  --help            显示这段说明

退出码：0 = 全部通过；1 = 有 FAIL。`

if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}

const liveIndex = args.indexOf('--live')
const projectIndex = args.indexOf('--project')
const liveBase = liveIndex >= 0 ? args[liveIndex + 1] : undefined
const liveProject = projectIndex >= 0 ? args[projectIndex + 1] : undefined

/**
 * 加载前置：任何 host 模块有语法错，这里点名报出来，而不是抛一条像
 * 「accept 脚本自己坏了」的栈。
 *
 * 真实踩过：`host/junk.js` 的文档注释里写了带通配符的路径，闭合符号提前
 * 结束了块注释，剩下的 `package` 在 ESM 严格模式下是保留字 → 整个 import
 * 链炸掉，宿主那边只表现为「pdsh 的工具全没了」且不留日志。所以失败时逐个
 * 文件试 import，把真正坏掉的那个文件打出来。
 */
async function loadHost(relative) {
  try {
    return await import(`${here.href}../${relative}`)
  } catch (error) {
    const first = String(error?.message ?? error).split('\n')[0]
    console.log(`FAIL  加载 ${relative}  [${first}]`)
    const names = (await fs.readdir(path.join(root, 'host')).catch(() => [])).filter((name) => name.endsWith('.js')).sort()
    const broken = []
    for (const name of names) {
      try {
        await import(`${here.href}../host/${name}`)
      } catch (inner) {
        broken.push(`host/${name}: ${String(inner?.message ?? inner).split('\n')[0]}`)
      }
    }
    console.log(broken.length
      ? `真正坏掉的文件：\n${broken.map((line) => `  - ${line}`).join('\n')}`
      : '单个文件都能加载 → 问题在导入顺序或循环依赖，不在语法。')
    console.log('\n=== 0 PASS / 1 FAIL ===\n加载失败，后续验收没有执行。')
    process.exit(1)
  }
}

const core = await loadHost('host/core.js')
const project = await loadHost('host/project.js')
const memory = await loadHost('host/memory.js')
const surface = await loadHost('host/surface.js')

const README = await fs.readFile(path.join(root, 'README.md'), 'utf8')
const results = { pass: 0, fail: 0, failed: [], notes: [] }

function check(ok, label, detail = '') {
  if (ok) {
    results.pass += 1
    console.log(`PASS  ${label}${detail ? `  [${detail}]` : ''}`)
  } else {
    results.fail += 1
    results.failed.push(label)
    console.log(`FAIL  ${label}${detail ? `  [${detail}]` : ''}`)
  }
}

// ------------------------------------------------------------------ sandbox
const git = core.git
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-accept-home-'))
process.env.DSH_HOME = home
const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-accept-'))
const projRoot = path.join(parent, 'proj')
await fs.mkdir(projRoot, { recursive: true })
await git(projRoot, 'init', '-q', '-b', 'main')
await git(projRoot, 'config', 'user.email', 'accept@example.com')
await git(projRoot, 'config', 'user.name', 'accept')
await fs.writeFile(path.join(projRoot, 'app.js'), 'export const v = 1\n')
await git(projRoot, 'add', '-A')
await git(projRoot, 'commit', '-q', '-m', 'init')
const headBefore = (await git(projRoot, 'rev-parse', 'HEAD')).stdout.trim()

console.log('— 文档 vs 实现 —')
const documentedTools = [
  ...new Set(
    README.split('\n')
      .filter((line) => /^\| /.test(line))
      .flatMap((line) => [...line.matchAll(/`(pdsh_[a-z_]+)/g)].map((match) => match[1])),
  ),
]
const registered = surface.createTools({})
check(
  registered.length === documentedTools.length && documentedTools.every((name) => registered.some((d) => d.name === name)),
  'README 工具表 = 实际注册的工具',
  `README ${documentedTools.length} / 注册 ${registered.length}`,
)
check(registered.length === 33, '工具数量为 33', String(registered.length))

const handlerSource = surface.createHandler({}, {}).toString()
const actions = [...handlerSource.matchAll(/case '([a-z.]+)':/g)].map((match) => match[1])
const routeClaim = README.match(/(\d+) 条 HTTP 路由/)
if (routeClaim) {
  check(Number(routeClaim[1]) === 1, `README 的路由数 (${routeClaim[1]}) = 实现的 1 条 /pdsh/api`, `${actions.length} 个动作`)
}

// scripts/bench.mjs 是文档承诺的一部分：脚本在、README 提到它
const benchScript = await fs.stat(path.join(root, 'scripts', 'bench.mjs')).then(() => true, () => false)
check(benchScript, 'scripts/bench.mjs 存在')
check(/npm run bench/.test(README), 'README 提到 npm run bench')

// 加载冒烟必须一直在：它挡的是「某个模块语法错把整条 import 链拖垮」，
// 删掉它等于把这道防线悄悄撤了（README 里承诺过，所以这里机械比对）。
const loadTest = await fs.stat(path.join(root, 'test', 'load.test.mjs')).then(() => true, () => false)
check(loadTest, 'test/load.test.mjs 存在（加载冒烟）')
check(/加载冒烟/.test(README), 'README 说明了加载冒烟')

// agent 预设：README 讲了这一节，patch 里就真的有那一行，反之亦然。
// 预设是纯声明，写漏了只有重启后「名单上多一个组不出会话的预设」才发现。
const patchText = await fs.readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
const hasPresetRow = /- id: preset-pdsh\b/.test(patchText)
check(hasPresetRow, 'cordis.patch.yml 声明了 preset-pdsh')
check(/### Agent 预设/.test(README), 'README 有 Agent 预设一节', hasPresetRow ? '' : 'patch 里没有 preset-pdsh')
check(/preset-pdsh|agent 预设 `pdsh`/.test(README), 'README 提到预设 pdsh')
const presetConfigId = patchText.match(/\n {8}id: (pdsh)\n/)
check(Boolean(presetConfigId), '预设的 config.id 为 pdsh', presetConfigId?.[1] ?? '缺 config.id')

const normalize = (raw) => {
  // 「（空）」是空字符串默认值的写法：config.save 认字符串，配置表也要能写出来。
  if (raw === '（空）') return ''
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^\d+MB$/i.test(raw)) return parseInt(raw, 10) * 1024 * 1024
  if (/^\d+(\.\d+)?$/.test(raw)) return Number(raw)
  return raw
}
for (const line of README.split('\n').filter((row) => /^\| `[a-zA-Z]+` \|/.test(row))) {
  const cells = line.split('|').map((cell) => cell.trim()).filter(Boolean)
  const keys = [...cells[0].matchAll(/`([a-zA-Z]+)`/g)].map((match) => match[1])
  const defaults = [...cells[1].matchAll(/`([^`]+)`/g)].map((match) => match[1])
  if (!keys.length || keys.length !== defaults.length) continue
  keys.forEach((key, i) => check(core.DEFAULT_CONFIG[key] === normalize(defaults[i]), `配置默认值 ${key} = ${defaults[i]}`, `代码 ${JSON.stringify(core.DEFAULT_CONFIG[key])}`))
}

console.log('\n— 授权 / 项目 —')
const auth = await project.authorizeProject(projRoot)
check(auth.ok === true, 'authorizeProject 成功')
check(await fs.stat(path.join(projRoot, '.pdsh', 'config.json')).then(() => true, () => false), '生成 .pdsh/config.json')
check((await git(projRoot, 'rev-parse', '--verify', '--quiet', 'refs/heads/PowerDSH')).ok, '创建 PowerDSH 分支')
check((await git(projRoot, 'rev-parse', 'HEAD')).stdout.trim() === headBefore, '授权不移动 HEAD')
check(/^\.pdsh\/$/m.test(await fs.readFile(path.join(projRoot, '.git', 'info', 'exclude'), 'utf8')), '.pdsh/ 写进 info/exclude')
const registry = JSON.parse(await fs.readFile(path.join(home, 'powerdsh', 'projects.json'), 'utf8'))
check(registry.projects.some((entry) => path.resolve(entry.root) === path.resolve(projRoot)), 'DSH_HOME 隔离生效（注册表在临时目录）')
const sub = path.join(projRoot, 'sublane')
await fs.mkdir(sub, { recursive: true })
const refusedSub = await project.authorizeProject(sub)
check(refusedSub.ok === false && /not-repo-root/.test(refusedSub.issues[0]), '子目录被拒（not-repo-root）')
const refusedPlain = await project.authorizeProject(await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-plain-')))
check(refusedPlain.ok === false && refusedPlain.issues[0] === 'not-a-git-repo', '非 git 目录被拒')

console.log('\n— 任务全链路 —')
const started = await memory.startTask(projRoot, { goal: '验收 README 全链路', worktree: true })
check(started.ok === true && started.task.id === 'task-001', 'startTask 切出 task-001')
check(started.task.branch === 'PowerDSH-task-001', '分支名 PowerDSH-task-001')
check((await git(started.task.worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim() === 'PowerDSH-task-001', 'worktree 在该分支上')
const second = await memory.startTask(projRoot, { goal: 'x' })
check(second.ok === false && /already active/.test(second.reason), '同一时刻只允许一个任务')

const fakeSession = {
  id: 'accept-1',
  firstLiveSeq: 0,
  seq: 4,
  snapshotEvents: (from, to) =>
    [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把 README 验一遍' }] } },
      {
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '验了 9 个工具' }, { type: 'reasoning', text: '推理不该落盘' }] } },
      },
      { type: 'tool/call', data: { name: 'Bash' } },
    ]
      .map((event, seq) => ({ ...event, seq }))
      .filter((event) => event.seq >= from && event.seq < to),
}
const recorded = await surface.recordTurn(fakeSession, { turn: 1, reason: 'completed' }, projRoot, { journalTurns: true })
check(recorded.ok === true, 'recordTurn 写入本轮对话')
const journalDir = core.journalDir(projRoot)
const journalFiles = await fs.readdir(journalDir)
const journalText = await fs.readFile(path.join(journalDir, journalFiles[0]), 'utf8')
check(/把 README 验一遍/.test(journalText), '用户正文落盘')
check(/验了 9 个工具/.test(journalText), '助手正文落盘')
check(!/推理不该落盘/.test(journalText), '推理块不落盘')
check(/工具：Bash/.test(journalText), '工具名汇总')
check(/-task-001\.md$/.test(journalFiles[0]), '流水归属活动任务')

await fs.writeFile(path.join(started.task.worktree, 'feature.js'), 'export const f = 1\n')
const done = await memory.finishTask(projRoot, {
  summary: 'README 验收通过',
  nodes: [
    { title: '验收：工具表与实现一致', summary: 'README 9 个工具全部注册', tags: ['验收', '文档'], body: '细节' },
    { title: '验收：任务链路', summary: 'worktree → 提交 → 合并 → 打标', tags: ['验收'] },
  ],
})
check(done.ok === true, 'finishTask 成功')
check(done.nodes.length === 2, '蒸馏出 2 个节点')
check((await fs.readdir(journalDir)).length === 0, '收尾后流水被删除')
check((await fs.readdir(core.tasksDir(projRoot))).includes('task-001.md'), '写任务文档')
check(/task-001/.test(await fs.readFile(path.join(projRoot, '.pdsh', 'PROJECT.md'), 'utf8')), 'PROJECT.md 追加任务记录')
const tag = (await git(projRoot, 'rev-parse', '--verify', '--quiet', 'refs/tags/pdsh/task/task-001^{commit}')).stdout.trim()
const tip = (await git(projRoot, 'rev-parse', 'refs/heads/PowerDSH')).stdout.trim()
check(tag === tip, '标签 = PowerDSH 末梢')
check((await git(projRoot, 'ls-tree', '-r', '--name-only', '-z', 'PowerDSH')).stdout.split('\0').includes('feature.js'), '任务分支代码合回 PowerDSH')
check((await git(projRoot, 'rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim() === 'main', '用户分支仍是 main')
check(
  (await git(projRoot, 'status', '--porcelain=v1')).stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .every((line) => !line.includes('.pdsh/')),
  '.pdsh/ 不出现在 git status',
)

console.log('\n— 记忆 —')
const hits = await memory.search(projRoot, '验收')
check(hits.length >= 1 && /验收/.test(hits[0].title), 'BM25 中文检索命中')
check((await memory.readNode(projRoot, hits[0].id)).text.includes('验收'), 'readNode 取回正文')
const inject = await memory.injectText(projRoot, 2400)
check(/PowerDSH 项目记忆/.test(inject) && inject.includes(hits[0].id), '注入目录含节点 id')
check((await memory.injectText(projRoot, 1)) === '', '注入预算过小则返回空（不半截）')
await fs.rm(path.join(core.indexDir(projRoot), 'nodes'), { recursive: true, force: true })
check((await memory.buildIndex(projRoot, { force: true })).markdown === 2 && (await memory.loadIndex(projRoot)).length === 2, '删掉索引可从 markdown 重建')

console.log('\n— 已知限制 —')
await git(projRoot, 'branch', 'PowerDSH-task-002', 'PowerDSH')
await fs.writeFile(path.join(projRoot, 'feature.js'), 'export const f = 2\n')
await core.commitPathsToBranch(projRoot, 'PowerDSH', ['feature.js'], 'side A')
await fs.writeFile(path.join(projRoot, 'feature.js'), 'export const f = 3\n')
await core.commitPathsToBranch(projRoot, 'PowerDSH-task-002', ['feature.js'], 'side B')
const beforeMerge = (await git(projRoot, 'rev-parse', 'refs/heads/PowerDSH')).stdout.trim()
const conflict = await core.mergeBranchInto(projRoot, 'PowerDSH', 'PowerDSH-task-002', 'merge')
check(conflict.ok === false && conflict.conflict === true, '冲突返回 conflict:true')
check((await git(projRoot, 'rev-parse', 'refs/heads/PowerDSH')).stdout.trim() === beforeMerge, '冲突时不移动分支')
const first = await memory.writeNode(projRoot, { title: '同一标题', summary: 's1' }, 'task-001')
const again = await memory.writeNode(projRoot, { title: '同一标题', summary: 's2' }, 'task-001')
check(first.id === again.id && (await memory.loadIndex(projRoot)).filter((entry) => entry.id === first.id).length === 1, '同标题同一天覆盖，不重复')

// --------------------------------------------------------------------- live
if (liveBase) {
  console.log(`\n— 活体 ${liveBase} —`)
  const call = async (action, { method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(`${liveBase}/pdsh/api?${new URLSearchParams({ action })}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      /* raw text only */
    }
    return { status: response.status, json, text }
  }
  const state = await call('state')
  check(state.status === 200 && state.json.ok === true, 'GET state 可用')
  check(Array.isArray(state.json.projects), 'state 返回 projects')
  check(typeof state.json.auto?.fired === 'number', 'state 带续推计数')
  results.notes.push(state.json.journal ? 'state 含 journal 计数（host 是新进程）' : 'state 不含 journal 字段 → host 还没重启')
  const projects = await call('projects')
  const target = projects.json.projects?.[0]
  if (target) {
    const list = await call('memory.list', { method: 'POST', body: { root: target.root, limit: 20 } })
    check(list.status === 200 && Array.isArray(list.json.nodes), 'memory.list 可用', target.title)

    // 导出是 host 侧新路由：进程没重启时会 404，这不是失败，是"该重启了"
    const exported = await call('memory.export', { method: 'POST', body: { root: target.root } })
    if (exported.json && /unknown action/.test(String(exported.json.error ?? ''))) {
      results.notes.push('memory.export 尚未在活体生效 → host 需要重启')
    } else {
      check(exported.status === 200 && exported.json.ok === true, 'memory.export 可用', exported.json?.path)
      check((exported.json.nodes ?? 0) >= 0 && (exported.json.bytes ?? 0) > 0, 'memory.export 写出了文件', `${exported.json.bytes} 字节`)
    }
    const missingRoot = await call('memory.list', { method: 'POST', body: {} })
    check(missingRoot.status === 400, '缺 root 返回 400')
  }
  check((await call('nope.nothing')).status === 404, '未知动作返回 404')
  check((await call('state', { headers: { origin: 'http://evil.example' } })).status === 403, '跨源请求返回 403')

  if (liveProject) {
    const start = await call('task.start', { method: 'POST', body: { root: liveProject, goal: '活体验收', worktree: true } })
    check(start.status === 200 && start.json.ok === true, 'task.start 在活体里开任务', start.json?.task?.id)
    const stop = await call('task.done', {
      method: 'POST',
      body: { root: liveProject, summary: '活体验收通过', nodes: [{ title: '活体验收节点', summary: '通过 HTTP 写入', tags: ['验收'] }] },
    })
    check(stop.status === 200 && stop.json.ok === true, 'task.done 在活体里收尾')
    check(stop.json?.merge?.ok === true, '任务分支合回 PowerDSH')
  } else {
    results.notes.push('未给 --project，跳过活体任务往返（只做了只读检查）')
  }
}

console.log(`\n=== ${results.pass} PASS / ${results.fail} FAIL ===`)
if (results.failed.length) console.log('FAILED:\n' + results.failed.map((label) => `  - ${label}`).join('\n'))
if (results.notes.length) console.log('NOTES:\n' + results.notes.map((note) => `  - ${note}`).join('\n'))
console.log(`临时仓库：${projRoot}`)
process.exitCode = results.fail ? 1 : 0
