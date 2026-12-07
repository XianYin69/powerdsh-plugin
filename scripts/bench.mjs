#!/usr/bin/env node
/**
 * PowerDSH 大库基准：1000 条记忆节点下四项关键操作的耗时与阈值判定。
 *
 * 只读仓库里的 host 模块，不改任何已有文件。所有写入都发生在
 * `os.tmpdir()` 下的两个临时目录里：
 *   - 临时仓库（git init + 1 次提交 + authorizeProject）
 *   - 临时 DSH_HOME（projects.json / sessions.json 落这里）
 * 全程不读写真实的 `~/.dsh/powerdsh`。
 *
 * 用法：node scripts/bench.mjs
 * 退出码：四项全部在阈值内为 0，任一项超过阈值为 1。
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { MEMORY_BRANCH, estimateTokens, git, nowIso } from '../host/core.js'
import {
  buildIndex,
  injectText,
  loadIndex,
  parseNodeFile,
  readNode,
  readNodeBody,
  renderExport,
  search,
  writeNode,
} from '../host/memory.js'
import { authorizeProject } from '../host/project.js'

// ------------------------------------------------------------------ 参数

const NODE_COUNT = 1000
const WARMUP_RUNS = 2
const MEASURED_RUNS = 3
const SEARCH_QUERY = '部署'
const SEARCH_LIMIT = 8
const INJECT_CAP_TOKENS = 2400
// readNode 内部每次都重读全量索引（1000 份 JSON），100 次就是十万次读盘；
// 基准按题目要求至少覆盖 100 条，其余直接按索引里的 file 读正文。
const READ_NODE_SAMPLE = 100

const CHECKS = [
  { name: 'buildIndex', label: '全量重建索引', limitMs: 20000 },
  { name: 'search', label: `检索（词「${SEARCH_QUERY}」top${SEARCH_LIMIT}）`, limitMs: 2000 },
  { name: 'injectText', label: `注入目录（上限 ${INJECT_CAP_TOKENS} tokens）`, limitMs: 1000 },
  { name: 'renderExport', label: '导出渲染（纯拼接）', limitMs: 5000 },
  { name: 'exportData', label: '导出端到端（读全部正文 + 渲染）', limitMs: 30000 },
]

// -------------------------------------------------------------- 合成语料

const CN_NOUN = [
  '部署', '回滚', '发布', '索引', '检索', '迁移', '快照', '分支', '工作树', '蒸馏',
  '验收', '清单', '门禁', '日志', '写盘', '并发', '超时', '重试', '缓存', '任务卡',
  '记忆节点', '上下文', '预算', '门禁结论', '产物', '评审', '缺陷', '版本', '环境', '探针',
]
const CN_VERB = [
  '重建', '收敛', '校验', '回填', '剪枝', '分片', '落地', '对齐', '收口', '探测',
  '回归', '去重', '复核', '排序', '预热', '合并', '归档', '重排', '打标', '切片',
]
const CN_TAIL = ['即可', '再继续', '不要跳过', '先量后判', '留证据', '按顺序来', '以免假绿', '只信实测']
const EN_WORDS = [
  'deploy', 'rollback', 'index', 'search', 'inject', 'export', 'snapshot', 'worktree',
  'median', 'threshold', 'warmup', 'token', 'budget', 'branch', 'commit', 'cache',
  'probe', 'gate', 'pipeline', 'benchmark',
]
const CN_TAGS = ['发布', '索引', '迁移', '快照', '门禁', '回滚', '并发', '评审']

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rand, list) => list[Math.floor(rand() * list.length)]

/** 一句中英混合的中文短句（确定性随机）。 */
function cnClause(rand) {
  const verb = pick(rand, CN_VERB)
  const noun = pick(rand, CN_NOUN)
  const verb2 = pick(rand, CN_VERB)
  const noun2 = pick(rand, CN_NOUN)
  const roll = rand()
  if (roll < 0.2) return `${verb}${noun}（${pick(rand, EN_WORDS)}）`
  if (roll < 0.45) return `${verb}${noun}时顺带${verb2}${noun2}`
  if (roll < 0.7) return `先把${noun}${verb}，再${verb2}${noun2}`
  if (roll < 0.85) return `${noun}${pick(rand, CN_TAIL)}`
  return `${verb}${noun}，${verb2}${noun2}`
}

/** 长度落在 [min, max] 区间的合成中文正文。 */
function cnText(rand, min, max) {
  const target = min + Math.floor(rand() * (max - min + 1))
  let text = ''
  while (text.length < target) text += `${cnClause(rand)}，`
  return text.slice(0, target).replace(/[，、；]+$/, '')
}

function buildNode(i, rand) {
  const slugWord = pick(rand, EN_WORDS)
  const summary = `${cnText(rand, 40, 70)}（${slugWord} ${i}）`
  const body = [
    '## 背景',
    '',
    cnText(rand, 110, 170),
    '',
    '## 处置',
    '',
    cnText(rand, 60, 130),
    '',
    `- 关键命令：\`git ${pick(rand, ['rev-parse', 'update-ref', 'commit-tree', 'merge-tree'])}\``,
    `- 观察：${pick(rand, CN_VERB)}完成，${pick(rand, CN_TAIL)}（${slugWord}）`,
  ].join('\n')
  return {
    title: `部署 deploy ${i}`,
    summary,
    tags: ['部署', 'deploy', pick(rand, CN_TAGS)],
    created: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
    body,
  }
}

// ------------------------------------------------------------------ 输出

const say = (line = '') => console.log(line)
const fmt = (ms) => ms.toFixed(1)

// ---------------------------------------------------------------- 环境搭建

async function seedRepo(root) {
  const init = await git(root, 'init')
  if (!init.ok) throw new Error(`git init 失败：${init.stderr.trim()}`)
  const configs = [
    ['user.email', 'bench@powerdsh.invalid'],
    ['user.name', 'PowerDSH Bench'],
    ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false'],
  ]
  for (const [key, value] of configs) {
    const done = await git(root, 'config', key, value)
    if (!done.ok) throw new Error(`git config ${key} 失败：${done.stderr.trim()}`)
  }
  await fs.writeFile(path.join(root, 'seed.txt'), 'PowerDSH bench fixture\n', 'utf8')
  const added = await git(root, 'add', '-A')
  if (!added.ok) throw new Error(`git add 失败：${added.stderr.trim()}`)
  const commit = await git(root, 'commit', '-m', 'bench: 基准初始提交')
  if (!commit.ok) throw new Error(`git commit 失败：${commit.stderr.trim()}`)
}

async function generateNodes(root, count) {
  const rand = mulberry32(20261207)
  const stats = { bodyMin: Infinity, bodyMax: 0, summaryMin: Infinity, summaryMax: 0 }
  for (let i = 1; i <= count; i += 1) {
    const node = buildNode(i, rand)
    stats.bodyMin = Math.min(stats.bodyMin, node.body.length)
    stats.bodyMax = Math.max(stats.bodyMax, node.body.length)
    stats.summaryMin = Math.min(stats.summaryMin, node.summary.length)
    stats.summaryMax = Math.max(stats.summaryMax, node.summary.length)
    await writeNode(root, node, `task-${i % 20}`)
  }
  return stats
}

/**
 * 导出用的 nodes：正文来源两手抓，如实记账。
 * 前 READ_NODE_SAMPLE 条走 readNode（题目要求），其余按索引里的 file 直接读盘，
 * 并用 parseNodeFile 剥掉 front matter —— 得到的就是 readNode 会返回的那个 body，
 * 否则整份文件（含 front matter 与重复的标题/摘要）会被当成正文塞进导出。
 */
async function collectExportNodes(root, entries) {
  const nodes = []
  let viaReadNode = 0
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (i < READ_NODE_SAMPLE) {
      const node = await readNode(root, entry.id)
      if (node) {
        nodes.push({ ...entry, body: node.body })
        viaReadNode += 1
        continue
      }
    }
    const text = await fs.readFile(path.join(root, entry.file), 'utf8')
    nodes.push({ ...entry, body: parseNodeFile(text).body })
  }
  return { nodes, viaReadNode, viaFile: nodes.length - viaReadNode }
}

// ------------------------------------------------------------------ 计时

/** 2 次预热 + 3 次实测取中位数。 */
async function benchCase(check, run) {
  for (let i = 0; i < WARMUP_RUNS; i += 1) await run()
  const samples = []
  for (let i = 0; i < MEASURED_RUNS; i += 1) {
    const started = performance.now()
    await run()
    samples.push(performance.now() - started)
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const ok = median <= check.limitMs
  say(
    `${ok ? 'PASS' : 'FAIL'} ${check.label}（${check.name}） ${fmt(median)}ms (阈值 ${check.limitMs}ms)`,
  )
  say(
    `     样本 ${samples.map(fmt).join(' / ')} ms；预热 ${WARMUP_RUNS} 次，${MEASURED_RUNS} 次取中位数`,
  )
  return { ...check, median, samples, ok }
}

// ------------------------------------------------------------------ 主流程

async function main() {
  const startedAt = performance.now()
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-bench-repo-'))
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-bench-home-'))
  const previousHome = process.env.DSH_HOME
  // 必须在 authorizeProject 之前生效：dshHome() 是调用时读取环境变量。
  process.env.DSH_HOME = home

  let exitCode = 0
  try {
    say('== PowerDSH 大库基准 ==')
    say(`节点规模 ${NODE_COUNT}；操作五个；判定口径 中位数 <= 阈值`)
    say(`临时仓库：${root}`)
    say(`临时 DSH_HOME：${home}（真实用户目录不会被读写）`)
    say('')

    await seedRepo(root)
    const authorized = await authorizeProject(root, { title: 'bench-fixture' })
    if (!authorized.ok) {
      throw new Error(`authorizeProject 失败：${authorized.stage} ${authorized.reason ?? authorized.issues ?? ''}`)
    }
    const branchTip = await git(root, 'rev-parse', '--verify', '--quiet', MEMORY_BRANCH)
    if (!branchTip.ok || !branchTip.stdout.trim()) throw new Error(`分支 ${MEMORY_BRANCH} 未建立`)
    say(`[1/4] 仓库就绪：git init + 1 次提交 + authorizeProject，分支 ${MEMORY_BRANCH} @ ${branchTip.stdout.trim().slice(0, 8)}`)

    const genStarted = performance.now()
    const genStats = await generateNodes(root, NODE_COUNT)
    const genMs = performance.now() - genStarted
    const entries = await loadIndex(root)
    const taskCount = new Set(entries.map((e) => e.task)).size
    say(`[2/4] 已落盘 ${entries.length} 条节点，覆盖 ${taskCount} 个任务，生成耗时 ${fmt(genMs)}ms`)
    say(
      `     语料实测：正文 ${genStats.bodyMin}~${genStats.bodyMax} 字符，摘要 ${genStats.summaryMin}~${genStats.summaryMax} 字符，标题形如「部署 deploy N」`,
    )
    say('')

    const exportPrep = await collectExportNodes(root, entries)
    say(`[3/4] 导出语料就绪：${exportPrep.nodes.length} 条节点正文（readNode ${exportPrep.viaReadNode} 条 + 直接读盘 ${exportPrep.viaFile} 条）`)
    say('')

    const last = {}
    const results = []

    results.push(
      await benchCase(CHECKS[0], async () => {
        last.buildIndex = await buildIndex(root, { force: true })
      }),
    )
    say(`     重建结果：markdown ${last.buildIndex.markdown} 条，写入 ${last.buildIndex.written} 条，未变 ${last.buildIndex.unchanged} 条`)

    results.push(
      await benchCase(CHECKS[1], async () => {
        last.search = await search(root, SEARCH_QUERY, SEARCH_LIMIT)
      }),
    )
    say(
      `     命中 ${last.search.length} 条（检索词命中全部节点，属最坏情况），最高分 ${(last.search[0]?.score ?? 0).toFixed(3)}`,
    )

    results.push(
      await benchCase(CHECKS[2], async () => {
        last.injectText = await injectText(root, INJECT_CAP_TOKENS)
      }),
    )
    say(
      `     目录文本 ${last.injectText.length} 字符 / 约 ${estimateTokens(last.injectText)} tokens，列出 ${last.injectText.split('\n').filter((l) => l.startsWith('- [')).length} 条`,
    )

    results.push(
      await benchCase(CHECKS[3], async () => {
        last.renderExport = renderExport({
          project: 'bench-fixture',
          generatedAt: nowIso(),
          nodes: exportPrep.nodes,
        })
      }),
    )
    say(
      `     导出文本 ${last.renderExport.length} 字符 / 约 ${estimateTokens(last.renderExport)} tokens，节点 ${exportPrep.nodes.length} 条`,
    )

    // 端到端：导出路由真正做的事——逐条取正文（readNodeBody，不重读索引）再渲染。
    // 这里正是 readNode() 会退化成 O(n²) 的地方，单独计一条基准盯着。
    results.push(
      await benchCase(CHECKS[4], async () => {
        const nodes = []
        for (const entry of entries) {
          const body = await readNodeBody(root, entry)
          if (body !== null) nodes.push({ ...entry, body })
        }
        last.exportData = renderExport({ project: 'bench-fixture', generatedAt: nowIso(), nodes })
        last.exportDataCount = nodes.length
      }),
    )
    say(
      `     端到端导出 ${last.exportData.length} 字符，节点 ${last.exportDataCount} 条（正文走 readNodeBody，不重读索引）`,
    )
    say('')

    const failed = results.filter((r) => !r.ok)
    const totalMs = performance.now() - startedAt
    say('[4/4] 汇总')
    say(
      `汇总：${results.length - failed.length}/${results.length} 项在阈值内；最慢 ${[...results].sort((a, b) => b.median - a.median)[0].name} ${fmt([...results].sort((a, b) => b.median - a.median)[0].median)}ms；总耗时 ${fmt(totalMs)}ms`,
    )
    if (failed.length) {
      say(`结论：${failed.map((r) => `${r.name} 中位数 ${fmt(r.median)}ms 超过阈值 ${r.limitMs}ms`).join('；')}，大库基准不通过`)
      exitCode = 1
    } else {
      say('结论：1000 条节点规模下五项操作均低于阈值，可作为大库基准通过')
    }
  } catch (error) {
    say('')
    say(`基准执行失败：${error?.message ?? error}`)
    exitCode = 1
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    const removed = []
    for (const dir of [root, home]) {
      try {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        removed.push(dir)
      } catch (error) {
        say(`临时目录清理失败（保留待人工处理）：${dir} —— ${error?.message ?? error}`)
      }
    }
    say(`清理：已删除临时目录 ${removed.length}/2`)
  }
  process.exitCode = exitCode
}

await main()
