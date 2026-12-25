/**
 * 体检（doctor）：一条命令回答"现在这版跑得对吗"。
 *
 * 为什么要它：判断"重启有没有生效 / 队列还在不在 / 配置有没有残留"以前全靠手敲
 * （boot.commit 对 HEAD、读 continue-queue.json、数配置键），每次都要重新想一遍。
 * 这里把那些检查固定下来，每项独立——某一项炸了不能让整体体检变成新的谜题。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  DEFAULT_CONFIG,
  MEMORY_BRANCH,
  dshHome,
  continueQueuePath,
  loadConfig,
  nodesDir,
  pdshDir,
  readContinueQueue,
  readJson,
  run,
  writeContinueQueue,
} from './core.js'
import { buildIndex, loadIndex } from './memory.js'
import { memoryGuardInstalled, syncStatus } from './sync.js'
import { foldingStatus, noisyMemories, scanContent } from './junk.js'
import { listOrphans } from './backup.js'
import { droppedRules, loadRules } from './rules.js'
import { taskCleanupDoctor } from './task-cleanup.js'
import { readRegressionLedger, regressionSummary } from './regression.js'
import { budgetSummary, readBudgetLedger } from './budget.js'
import { readDigestState } from './digest.js'

/** One check: never throws — a broken probe becomes ok:false with the reason. */
async function check(id, title, fn) {
  try {
    const result = await fn()
    return { id, title, ok: result?.ok !== false, detail: String(result?.detail ?? '') }
  } catch (error) {
    return { id, title, ok: false, detail: String(error?.message ?? error) }
  }
}

/**
 * Run every probe against one project root.
 *
 * @param {string} root project root (the repo PowerDSH took over)
 * @param {{ boot?: object|null, hydration?: boolean, rebuild?: boolean }} options
 *   boot: the running process's boot info, so "重启生效了吗" can be answered
 *   hydration: whether the persisted continue queue has been read back
 *   rebuild: repair the memory index when it drifts (default: report only)
 */
export async function runDoctor(root, { boot = null, hydration = false, rebuild = false, tools = null, sample = '' } = {}) {
  const checks = []

  checks.push(
    await check('boot', '运行时版本', async () => ({
      ok: Boolean(boot?.commit) || Boolean(boot?.error === ''),
      detail: boot
        ? `${boot.version ? `v${boot.version} · ` : ''}commit ${boot.commit ?? '?'} · branch ${boot.branch ?? '?'} · pid ${boot.pid ?? '?'} · 起于 ${boot.startedAt ?? '?'}`
        : '拿不到 boot 信息（进程外调用？）',
    })),
  )

  // 工具面只在插件自己的进程里能取到（runDoctor 也被测试与进程外调用），
  // 拿不到就不放这一项——比放一项永远 ok 的假绿灯诚实。
  if (tools) {
    checks.push(
      await check('tools', '工具注册面', async () => {
        const registered = Array.isArray(tools.registered) ? tools.registered : []
        const failed = Array.isArray(tools.failed) ? tools.failed : []
        if (!registered.length && !failed.length) return { ok: false, detail: '还没有注册记录：宿主可能没走到工具注册那段' }
        if (!failed.length) return { ok: true, detail: `${registered.length} 个工具全部注册成功` }
        return {
          ok: false,
          detail: `${registered.length} 个注册成功，${failed.length} 个失败：${failed.map((item) => `${item.name}（${item.reason}）`).join('；')}`,
        }
      }),
    )
  }

  checks.push(
    await check('head-match', '跑的是不是最新代码', async () => {
      const repo = boot?.root
      if (!repo) return { ok: false, detail: 'boot.root 缺失，无法对比仓库 HEAD' }
      const head = await run('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'])
      const headSha = head.ok ? head.stdout.trim() : ''
      if (!headSha) return { ok: false, detail: `读不到 ${repo} 的 HEAD：${head.stderr?.trim() || '未知错误'}` }
      const same = Boolean(boot?.commit) && headSha === boot.commit
      return {
        ok: same,
        detail: same
          ? `进程 ${boot.commit} = 仓库 HEAD ${headSha}（host/ 改动已生效）`
          : `进程跑的是 ${boot?.commit ?? '?'}，仓库 HEAD 是 ${headSha} —— host/ 改动要重启 DSH 才生效`,
      }
    }),
  )

  checks.push(
    await check('sync', '本地与远端是否同步', async () => {
      const status = await syncStatus(root)
      if (!status.ok) return { ok: false, detail: `读不到同步状态：${status.reason ?? 'unknown'}` }
      if (status.reason === 'no-upstream') return { ok: true, detail: '这个分支没有上游，不需要同步' }
      if (status.ahead === null) return { ok: false, detail: `上游 ${status.upstream ?? '?'} 在，但算不出 ahead/behind` }
      return {
        ok: status.synced,
        detail: status.synced
          ? `与 ${status.upstream} 一致（${status.head}）`
          : `${status.upstream}：领先 ${status.ahead} 个、落后 ${status.behind} 个提交 —— 用 pdsh_git {action:"push"} 推`,
      }
    }),
  )

  checks.push(
    await check('memory-guard', '记忆分支不会推到远端', async () => {
      const guard = await memoryGuardInstalled(root)
      return {
        ok: guard.installed,
        detail: guard.installed
          ? 'pre-push 钩子已装：要推的 ref 里含记忆分支会被拦下'
          : '没有 pre-push 钩子——手动 git push 有可能把记忆分支推出去（调 pdsh_git action=install-guard 装上）',
      }
    }),
  )

  checks.push(
    await check('project', '项目与记忆分支', async () => {
      const branch = await run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `refs/heads/${MEMORY_BRANCH}`])
      const hasPdsh = await fs.stat(pdshDir(root)).then(() => true, () => false)
      return {
        ok: hasPdsh && branch.ok,
        detail: `${hasPdsh ? '已授权（.pdsh/ 在）' : '未授权：没有 .pdsh/ 目录'} · ${branch.ok ? `${MEMORY_BRANCH} 分支在` : `缺少 ${MEMORY_BRANCH} 分支`}`,
      }
    }),
  )

  checks.push(
    await check('config', '配置里的残留键', async () => {
      const saved = await loadConfig(root)
      // createdAt/updatedAt 是脚手架与开关写入的元数据，不算"旧版残留"。
      const known = new Set([...Object.keys(DEFAULT_CONFIG), 'createdAt', 'updatedAt', 'configLayer'])
      const unknown = Object.keys(saved).filter((key) => !known.has(key))
      const aux = {
        provider: String(saved.auxProvider ?? ''),
        model: String(saved.auxModel ?? ''),
      }
      const half = Boolean(aux.provider) !== Boolean(aux.model)
      return {
        ok: unknown.length === 0 && !half,
        detail:
          (unknown.length ? `配置里有 DEFAULT_CONFIG 不认的键：${unknown.join(', ')}（多半是旧版残留，可删）` : `配置键全部认识（${Object.keys(saved).length} 条）`) +
          (half ? ` · auxProvider/auxModel 只填了一半，等于没填` : ` · 辅助模型路由：${aux.provider && aux.model ? `${aux.provider}/${aux.model}` : '留空（跟随会话）'}`),
      }
    }),
  )

  checks.push(
    await check('queue', '续推队列落盘', async () => {
      const before = await readContinueQueue()
      const entries = Object.entries(before)
      const bad = entries.filter(([, entry]) => !entry || typeof entry !== 'object' || typeof entry.text !== 'string' || !Number.isFinite(Number(entry.at)))
      await writeContinueQueue(before) // 同一份内容再写一次：证明这条路径能往返，不丢条目
      const after = await readContinueQueue()
      const roundTrip = Object.keys(after).length === entries.length
      return {
        ok: bad.length === 0 && roundTrip,
        detail: `${entries.length} 条待投递指令 · 路径 ${continueQueuePath()} · 往返写回${roundTrip ? '一致' : '丢条目！'}` + (bad.length ? ` · ${bad.length} 条形状不对` : ''),
      }
    }),
  )

  checks.push(
    await check('memory', '记忆索引与节点数', async () => {
      const files = await fs.readdir(nodesDir(root)).catch(() => [])
      const nodes = files.filter((name) => name.endsWith('.md') && !name.startsWith('.'))
      // loadIndex() 返回数组；老版本返回 { nodes }。两种都认。
      const countOf = (value) => (Array.isArray(value) ? value.length : Array.isArray(value?.nodes) ? value.nodes.length : 0)
      const entries = countOf(await loadIndex(root))
      if (nodes.length === 0) return { ok: true, detail: '还没有记忆节点' }
      if (entries === nodes.length) return { ok: true, detail: `${nodes.length} 个节点，索引一致` }
      if (!rebuild) {
        return { ok: false, detail: `${nodes.length} 个节点但索引里 ${entries} 条（索引漂了；action=doctor&rebuild=1 可重建）` }
      }
      await buildIndex(root, { force: true })
      const now = countOf(await loadIndex(root))
      return { ok: now === nodes.length, detail: `已重建索引：${nodes.length} 个节点 → 索引 ${now} 条` }
    }),
  )

  checks.push(
    await check('writable', '.pdsh 可写', async () => {
      const target = path.join(root, '.pdsh', `.doctor-${process.pid}.tmp`)
      await fs.writeFile(target, 'probe')
      await fs.unlink(target)
      return { ok: true, detail: '写入并删除探针文件成功' }
    }),
  )

  checks.push(
    await check('hydration', '续推队列是否已读回', async () => ({
      ok: true,
      detail: hydration ? '本次进程已把盘上的队列读回来' : '尚未读回（第一次问 /state 或 doctor 时会读）',
    })),
  )

  checks.push(
    await check('home', 'DSH_HOME 与队列位置', async () => ({
      ok: true,
      detail: `${dshHome()} · 队列 ${continueQueuePath()}`,
    })),
  )

  // 规则预算：被挤掉的规则文件必须点名。
  // 这一项存在的原因很具体：`.pdsh/rules.md` 里写过「改完立刻 import 冒烟」，
  // 但它排在 900 token 预算线之外，**从未进过注入**——文件在、规矩等于不存在。
  // 后来真的踩了那次 `Unexpected strict mode reserved word`。尾注虽然也会写，
  // 但尾注本身就在被截断的预算里，所以体检要能独立回答这个问题。
  checks.push(
    await check('rules', '规则是否真的进了注入', async () => {
      const saved = await loadConfig(root)
      const rules = await loadRules(root, { capTokens: Number(saved.rulesTokens ?? DEFAULT_CONFIG.rulesTokens) })
      if (!rules.ok) return { ok: true, detail: '没有规则文件（不占预算）' }
      const lost = droppedRules(rules)
      const head = `${rules.files.length} 个文件 / ${rules.tokens} token（上限 ${rules.budget.capTokens}）`
      if (!lost.length) return { ok: true, detail: `${head} · 全部进了注入` }
      const names = lost.map((entry) => `${entry.label}${entry.status === 'dropped' ? '（整段未注入）' : `（还有 ${entry.lines} 行未注入）`}`)
      return { ok: false, detail: `${head} · 未进注入：${names.join('、')} —— 这些规矩现在不约束模型，精简或调高 rulesTokens` }
    }),
  )

  // 垃圾信息处理机制：四类状态集中在这里观测。全部只读/只报告，绝不落手。
  checks.push(
    await check('junk', '垃圾信息处理机制', async () => {
      const saved = await loadConfig(root)
      const cfg = {
        junkMemoryFilter: saved.junkMemoryFilter !== false,
        junkMinSummaryChars: Number(saved.junkMinSummaryChars ?? DEFAULT_CONFIG.junkMinSummaryChars),
        junkContentFilter: saved.junkContentFilter === true,
        junkContentRules: saved.junkContentRules ?? [],
        junkContentWhitelist: saved.junkContentWhitelist ?? [],
        junkFoldingObserve: saved.junkFoldingObserve !== false,
      }
      const index = await loadIndex(root).catch(() => [])
      const noisy = cfg.junkMemoryFilter ? noisyMemories(index, { minSummaryChars: cfg.junkMinSummaryChars }) : []
      const content = sample
        ? scanContent(sample, { enabled: cfg.junkContentFilter, rules: cfg.junkContentRules, whitelist: cfg.junkContentWhitelist })
        : { enabled: cfg.junkContentFilter, hits: [] }
      const setting = saved.backupDir ?? DEFAULT_CONFIG.backupDir
      const orphans = await listOrphans(root, setting).catch(() => [])
      const bytes = orphans.reduce((sum, item) => sum + Number(item.bytes ?? 0), 0)
      const folding = cfg.junkFoldingObserve
        ? await foldingStatus({ readJson, readDir: fs.readdir, dshHomePath: dshHome(), fs }).catch(() => null)
        : null
      const parts = [
        `记忆去噪 ${cfg.junkMemoryFilter ? '开' : '关'}（${noisy.length} 条待排除，只标记不删）`,
        `内容过滤 ${cfg.junkContentFilter ? '开' : '关（默认）'}（本次命中 ${content.hits.length}${content.skippedByWhitelist ? '，白名单放行' : ''}）`,
        `残留备份 ${orphans.length} 个 / ${bytes} 字节（默认只报告）`,
        folding ? `过程折叠 ${folding.foldedCount}/${folding.profiles.length} profile 已折叠（只读）` : '过程折叠观测关',
      ]
      return { ok: true, detail: parts.join(' · ') }
    }),
  )

  // 任务生命周期出口：孤立 worktree / 残留任务分支要能被一条体检命令看见，
  // 而不是靠人记得去翻 .pdsh-worktrees。
  checks.push(
    await check('task-cleanup', '孤立任务 worktree 与分支', async () => {
      const report = await taskCleanupDoctor(root)
      return { ok: report.ok, detail: report.detail }
    }),
  )

  // 新能力状态：自动回归 / 预算闸门 / 定时摘要 / 记忆链接。全部只读。
  checks.push(
    await check('regression', '自动回归闭环', async () => {
      const cfg = await loadConfig(root).catch(() => ({}))
      const ledger = await readRegressionLedger(root).catch(() => null)
      if (!ledger) return { ok: true, detail: cfg.regressionEnabled === true ? '已开，但还没有回归台账（先 pdsh_regression {action:"set"} 设判据）' : '关（默认）· 用 pdsh_regression {action:"set"} 开启' }
      const s = regressionSummary(ledger)
      return {
        ok: s.status !== 'blocked',
        detail: `${s.enabled ? '开' : '关'} · 状态 ${s.status} · 第 ${s.round} 轮 · 连续绿 ${s.consecutiveGreen} · 无进展 ${s.noProgress}${s.hasIssue ? ' · 有僵局待拍板' : ''}`,
      }
    }),
  )

  checks.push(
    await check('budget', '预算真闸门', async () => {
      const cfg = await loadConfig(root).catch(() => ({}))
      const summary = budgetSummary(await readBudgetLedger().catch(() => null), cfg)
      if (!summary.enabled) return { ok: true, detail: '关（默认，三条线都是 0）' }
      const l = summary.limits
      return {
        ok: true,
        detail: `token ${l.tokens || '不限'} · 调用 ${l.calls || '不限'} · 金额 ${l.yuan ? `¥${l.yuan}` : '不限'} · 到线 ${summary.stops} 次 · 已授权继续 ${summary.grants} 次`,
      }
    }),
  )

  checks.push(
    await check('digest', '定时项目摘要', async () => {
      const cfg = await loadConfig(root).catch(() => ({}))
      if (cfg.digestEnabled !== true) return { ok: true, detail: '关（默认）· 用 pdsh_digest {action:"save"} 手动生成' }
      const state = await readDigestState(root).catch(() => null)
      return { ok: true, detail: state?.lastAt ? `开 · 上次 ${new Date(state.lastAt).toISOString()} · ${state.lastFile || ''}` : '开 · 还没生成过' }
    }),
  )

  const failed = checks.filter((item) => !item.ok)
  return {
    ok: failed.length === 0,
    root,
    generatedAt: new Date().toISOString(),
    checks,
    summary: failed.length === 0 ? `${checks.length} 项全过` : `${failed.length}/${checks.length} 项要处理：${failed.map((item) => item.title).join('、')}`,
  }
}
