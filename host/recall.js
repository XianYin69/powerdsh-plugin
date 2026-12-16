/**
 * 会话消息撤回：把消息 id 记进撤回清单，在 agent/pre-step 里从送给模型的
 * messages 中过滤掉——模型下一轮真正看不到，但 session.jsonl 原样保留可追溯。
 *
 * 状态存全局 ~/.dsh/powerdsh/recall.json（按 session id 分组），不进项目 git。
 * 只依赖 node:fs，不碰 DSH 的 session 写入 API。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

/** 快照上限：只缓存最近若干条消息用于 list / 按序号撤回。 */
export const DEFAULT_SNAPSHOT_LIMIT = 200

export const recallFile = (globalDir) => path.join(globalDir, 'recall.json')

/** 载入整份撤回状态；缺文件/坏文件都当空，不抛。 */
export async function loadRecall(globalDir, { readJsonImpl } = {}) {
  const file = recallFile(globalDir)
  try {
    const raw = readJsonImpl ? await readJsonImpl(file) : JSON.parse(await fs.readFile(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out = {}
    for (const [sid, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object') continue
      out[sid] = {
        ids: Array.isArray(entry.ids) ? entry.ids.map(String).filter(Boolean) : [],
        at: typeof entry.at === 'string' ? entry.at : null,
      }
    }
    return out
  } catch {
    return {}
  }
}

/** 原子写整份撤回状态。 */
export async function saveRecall(globalDir, state, { writeJsonImpl } = {}) {
  const file = recallFile(globalDir)
  if (writeJsonImpl) return writeJsonImpl(file, state)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
  await fs.rename(tmp, file)
}

const idsOf = (state, sid) => state[sid]?.ids ?? []

/** 一批消息 id 的撤回/恢复。ids 为具体 id 列表。 */
export async function mutateRecall(globalDir, sid, { recall = [], restore = [], clear = false } = {}) {
  const state = await loadRecall(globalDir)
  const current = new Set(idsOf(state, sid))
  if (clear) current.clear()
  for (const id of recall) if (id) current.add(String(id))
  for (const id of restore) current.delete(String(id))
  if (current.size) state[sid] = { ids: [...current], at: new Date().toISOString() }
  else delete state[sid]
  await saveRecall(globalDir, state)
  return [...current]
}

/** 用 session 的最新消息快照替换撤回清单（用于「按序号撤回」的解析结果）。 */
export async function setRecallIds(globalDir, sid, ids) {
  const state = await loadRecall(globalDir)
  const set = new Set(ids.map(String).filter(Boolean))
  if (set.size) state[sid] = { ids: [...set], at: new Date().toISOString() }
  else delete state[sid]
  await saveRecall(globalDir, state)
  return [...set]
}

/** 过滤掉已撤回的消息；返回 { messages, removed }。ids 遵循当前撤回清单。 */
export function filterRecalled(messages, recalledIds) {
  const removed = new Set(recalledIds.map(String))
  const kept = []
  let count = 0
  for (const message of messages ?? []) {
    if (message?.id !== undefined && removed.has(String(message.id))) {
      count += 1
      continue
    }
    kept.push(message)
  }
  return { messages: kept, removed: count }
}

/**
 * 消息快照：Session id → 最近 N 条消息的精简元信息。
 * 只在内存里，供 pdsh_recall list 把「第几条」映射成 id。
 */
export class RecallSnapshots {
  constructor(limit = DEFAULT_SNAPSHOT_LIMIT) {
    this.limit = limit
    this.map = new Map()
  }

  record(sid, messages) {
    if (!sid || !Array.isArray(messages)) return
    const rows = messages.map((m, index) => ({
      index,
      id: String(m?.id ?? ''),
      role: String(m?.role ?? '?'),
      preview: previewOf(m),
    })).filter((row) => row.id)
    // 保留全部序号，但截断到最近 limit 条（序号是原始下标，不重排）。
    this.map.set(sid, rows.slice(-this.limit))
  }

  list(sid) {
    return this.map.get(sid) ?? []
  }

  /** 把用户给的序号（0 起、可为负数表示倒数）解析成 id 列表。 */
  resolveIds(sid, indices) {
    const rows = this.list(sid)
    const out = []
    for (const raw of indices) {
      const n = Number(raw)
      if (!Number.isInteger(n)) continue
      const row = n < 0 ? rows[rows.length + n] : rows.find((r) => r.index === n)
      if (row?.id) out.push(row.id)
    }
    return out
  }

  clear(sid) {
    if (sid) this.map.delete(sid)
    else this.map.clear()
  }
}

function previewOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  let text = ''
  for (const block of blocks) {
    if (typeof block?.text === 'string') text += block.text
    else if (typeof block?.content === 'string') text += block.content
    if (text.length >= 120) break
  }
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > 100 ? `${clean.slice(0, 100)}…` : clean
}
