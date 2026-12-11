/**
 * 推送与同步：失败自动退避重试；面板/doctor 能看出「本地比远端多几个提交」。
 * 纯逻辑 + 注入式 runner，测试不需要真网络。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { MEMORY_BRANCH, git } from './core.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 读本地与上游的关系：ahead/behind，没有上游就说没有。 */
export async function syncStatus(root, { run = git } = {}) {
  try {
    const head = await run(root, 'rev-parse', '--short', 'HEAD')
    if (!head?.ok) return { ok: false, reason: 'not-a-git-repo', detail: String(head?.stderr ?? '').trim() }
    const name = await run(root, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')
    if (!name?.ok) {
      return { ok: true, head: head.stdout.trim(), upstream: null, ahead: null, behind: null, synced: false, reason: 'no-upstream' }
    }
    const upstream = name.stdout.trim()
    const counts = await run(root, 'rev-list', '--left-right', '--count', `${upstream}...HEAD`)
    if (!counts?.ok) {
      return { ok: true, head: head.stdout.trim(), upstream, ahead: null, behind: null, synced: false, reason: 'count-failed' }
    }
    const [behindText, aheadText] = counts.stdout.trim().split(/\s+/)
    const ahead = Number(aheadText) || 0
    const behind = Number(behindText) || 0
    return { ok: true, head: head.stdout.trim(), upstream, ahead, behind, synced: ahead === 0 && behind === 0 }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** 推送带退避重试：第 n 次失败后等 baseDelayMs × n，再试。 */
export async function pushWithRetry(root, { run = git, attempts = 3, baseDelayMs = 2000, sleep = wait, localOnly = true } = {}) {
  const tried = []
  const total = Math.max(1, Math.min(5, Number(attempts) || 3))
  // 记忆分支只在本机：它记的是「怎么做的」，不是给人看的代码，也没有远端备份的意义。
  const branch = await run(root, 'rev-parse', '--abbrev-ref', 'HEAD')
  const current = branch?.ok ? String(branch.stdout).trim() : ''
  if (localOnly && current === MEMORY_BRANCH) {
    return { ok: false, refused: true, attempts: 0, tried: [], reason: `${MEMORY_BRANCH} 是本地记忆分支，不推送远端` }
  }
  for (let attempt = 1; attempt <= total; attempt += 1) {
    const result = await run(root, 'push', 'origin', 'HEAD')
    const error = String(result?.stderr || result?.stdout || '').trim().slice(0, 300)
    tried.push({ attempt, ok: Boolean(result?.ok), error })
    if (result?.ok) return { ok: true, attempts: attempt, tried }
    if (attempt < total) await sleep(Math.max(0, baseDelayMs) * attempt)
  }
  return { ok: false, attempts: total, tried, reason: tried[tried.length - 1]?.error || 'push failed' }
}

/**
 * 装一道 pre-push 钩子：手敲 git push 也不会把记忆分支推出去。
 * 只拦「要推的 ref 里有记忆分支」这一种情况，其他推送原样放行。
 */
export async function installMemoryGuard(root) {
  try {
    const dir = path.join(root, '.git', 'hooks')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'pre-push')
    const body = [
      '#!/bin/sh',
      '# PowerDSH：记忆分支只在本机，不推远端。',
      'while read local_ref local_sha remote_ref remote_sha; do',
      '  case "$local_ref" in */' + MEMORY_BRANCH + ') echo "PowerDSH: 记忆分支不推送远端，已拦截" >&2; exit 1;; esac',
      'done',
      'exit 0',
      '',
    ].join('\n')
    await fs.writeFile(file, body, { mode: 0o755 })
    return { ok: true, file: path.relative(root, file) }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** 钩子在不在（doctor 用）。 */
export async function memoryGuardInstalled(root) {
  try {
    const file = path.join(root, '.git', 'hooks', 'pre-push')
    const text = await fs.readFile(file, 'utf8')
    return { ok: true, installed: text.includes(MEMORY_BRANCH) }
  } catch {
    return { ok: true, installed: false }
  }
}