/**
 * pdsh_issue：替代 ask_user_question 的「提问—回答」通道。
 *
 * 模型调 pdsh_issue 把问题与选项落盘，client 在对话流里渲染成可点击的卡，
 * 用户点选/填写答案，再经 /pdsh/api 回写。与 ask_user_question 的区别：问题
 * 与答案是持久记录（.pdsh/issues/），可追溯、可被任务收尾蒸馏，而不是一次性的暂停。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, estimateTokens, nowIso, pdshDir, writeJson } from './core.js'

/** 问题目录：项目内 .pdsh/issues/<id>.json。 */
export function issuesDir(root) {
  return path.join(pdshDir(root), 'issues')
}

function safeName(value) {
  const text = String(value ?? '').trim().toLowerCase()
  const cleaned = text.replace(/[^a-z0-9\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'issue'
}

/** 生成问题 id：yyyy-MM-dd-<slug>，同日同名时递增后缀。 */
async function nextIssueId(root, slug) {
  const date = new Date().toISOString().slice(0, 10)
  const base = `${date}-${safeName(slug)}`
  const dir = issuesDir(root)
  await fs.mkdir(dir, { recursive: true })
  let i = 1
  while (await fs.stat(path.join(dir, `${base}.json`)).catch(() => null)) {
    i += 1
  }
  return i === 1 ? base : `${base}-${i}`
}

/**
 * 把一个选项归一化成可显示的字符串。
 *
 * 模型偶尔会把 options 传成对象数组（如 [{label:'A'},{label:'B'}]），
 * 旧写法 String(item) 会得到三个 "[object Object]"，卡片上一个字都看不清。
 * 这里取常见文本字段；取不到就丢掉，绝不产出 "[object Object]"。
 */
export function optionText(item) {
  if (item === null || item === undefined) return ''
  if (typeof item === 'string') {
    const text = item.trim()
    // 字面量 "[object Object]" 也是坏值（模型/旧数据把对象 String() 过的结果）。
    return text === '[object Object]' ? '' : text
  }
  if (typeof item === 'number' || typeof item === 'boolean') return String(item)
  if (typeof item === 'object') {
    const candidate = item.label ?? item.text ?? item.title ?? item.name
      ?? item.value ?? item.option ?? item.description ?? ''
    const text = typeof candidate === 'string'
      ? candidate.trim()
      : candidate === null || candidate === undefined ? '' : String(candidate)
    return text === '[object Object]' ? '' : text
  }
  return ''
}

/** 新建一个问题（未回答状态）。 */
export async function createIssue(root, { title, question, options = [], context = '' } = {}) {
  const dir = issuesDir(root)
  await fs.mkdir(dir, { recursive: true })
  const id = await nextIssueId(root, title)
  const issue = {
    id,
    title: String(title ?? '').trim(),
    question: String(question ?? '').trim(),
    options: Array.isArray(options) ? options.map(optionText).filter(Boolean) : [],
    context: String(context ?? ''),
    status: 'open',
    answer: null,
    answeredBy: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
  await writeJson(path.join(dir, `${id}.json`), issue)
  return { ok: true, issue, file: path.join(dir, `${id}.json`) }
}

/** 回答一个问题；记录答案与选项（可自由文本）。 */
export async function answerIssue(root, id, { answer, option = null, note = '' } = {}) {
  const file = path.join(issuesDir(root), `${safeName(id)}.json`)
  const raw = await fs.readFile(file, 'utf8').catch(() => null)
  if (!raw) return { ok: false, reason: `问题 ${id} 不存在` }
  let issue
  try {
    issue = JSON.parse(raw)
  } catch {
    return { ok: false, reason: `问题 ${id} 的文件不是合法 JSON` }
  }
  if (issue.status === 'answered' || issue.status === 'closed') {
    return { ok: false, reason: `问题 ${id} 已是 ${issue.status} 状态，不能重复回答` }
  }
  const text = String(answer ?? '').trim()
  if (!text) return { ok: false, reason: 'answer 必填' }
  issue.status = 'answered'
  issue.answer = text
  issue.option = option ?? null
  issue.note = String(note ?? '')
  issue.updatedAt = nowIso()
  await writeJson(file, issue)
  return { ok: true, issue }
}

/** 关闭一个已回答的问题（不删记录，标记终态）。 */
export async function closeIssue(root, id) {
  const file = path.join(issuesDir(root), `${safeName(id)}.json`)
  const raw = await fs.readFile(file, 'utf8').catch(() => null)
  if (!raw) return { ok: false, reason: `问题 ${id} 不存在` }
  const issue = JSON.parse(raw)
  if (issue.status === 'open') return { ok: false, reason: `问题 ${id} 还没回答，不能关闭` }
  issue.status = 'closed'
  issue.updatedAt = nowIso()
  await writeJson(file, issue)
  return { ok: true, issue }
}

/** 列出问题，可按状态过滤。 */
export async function listIssues(root, { status = '', limit = 50 } = {}) {
  const dir = issuesDir(root)
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  const issues = []
  for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith('.json'))) {
    const raw = await fs.readFile(path.join(dir, entry.name), 'utf8').catch(() => null)
    if (!raw) continue
    let issue
    try {
      issue = JSON.parse(raw)
    } catch {
      continue
    }
    if (status && issue.status !== status) continue
    issues.push(issue)
  }
  issues.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
  const capped = Number.isFinite(Number(limit)) ? Number(limit) : 50
  return { ok: true, issues: issues.slice(0, Math.max(1, capped)), total: issues.length }
}

/** 取一个问题详情。 */
export async function getIssue(root, id) {
  const file = path.join(issuesDir(root), `${safeName(id)}.json`)
  const raw = await fs.readFile(file, 'utf8').catch(() => null)
  if (!raw) return { ok: false, reason: `问题 ${id} 不存在` }
  let issue
  try {
    issue = JSON.parse(raw)
  } catch {
    return { ok: false, reason: `问题 ${id} 的文件不是合法 JSON` }
  }
  return { ok: true, issue }
}

/** 待回答问题的投影（喂给 state/API，供 client 渲染）。 */
export async function openIssues(root) {
  const { issues } = await listIssues(root, { status: 'open' })
  return issues
}
