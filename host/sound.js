/**
 * 提示音：宿主侧只做「发生了需要用户注意的事」的事件台账，不发声。
 *
 * 浏览器侧轮询 `sound.events` 拿增量事件后按用户配置播放。事件落盘到
 * `<DSH_HOME>/powerdsh/sound.json`，所以页面刷新、宿主重启都不会丢「刚发生过」；
 * 用全局递增 seq + 会话过滤，多个会话各拿自己的事件但共用一个游标，不会串。
 *
 * 同类事件在 COALESCE_MS 窗口内合并：一轮里多次 record（例如 turn/end 又排了
 * 决策卡）只响一次，避免连珠炮。所有写盘都串行，避免并发 record 互相覆盖。
 */
import path from 'node:path'

import { globalDir, nowIso, readJson, writeJson } from './core.js'

/** 可被客户端勾选的事件种类；顺序即设置页展示顺序。 */
export const SOUND_KINDS = Object.freeze([
  'turn-complete', // 一轮回复完成
  'issue', // 决策卡等你拍板
  'decision', // 续推轮次用完的决策卡
  'consent', // 续推待确认
  'task-done', // 任务收尾
  'error', // 出错 / 熔断
])

const COALESCE_MS = 1500
const MAX_EVENTS = 300

export const soundPath = () => path.join(globalDir(), 'sound.json')

/** 坏值一律收敛成空台账，不让一份坏 JSON 把提示音整条线弄挂。 */
export function normalizeSoundStore(raw) {
  const sessions = {}
  const source = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
  for (const [id, value] of Object.entries(source)) {
    if (!id || !value || typeof value !== 'object') continue
    sessions[id] = {
      seq: Number.isFinite(Number(value.seq)) ? Math.max(0, Math.floor(Number(value.seq))) : 0,
      events: Array.isArray(value.events)
        ? value.events
            .filter((event) => event && typeof event === 'object' && Number.isFinite(Number(event.seq)))
            .slice(-MAX_EVENTS)
            .map((event) => ({
              seq: Math.floor(Number(event.seq)),
              kind: String(event.kind ?? ''),
              at: String(event.at ?? ''),
            }))
        : [],
    }
  }
  return { version: 1, seq: Number.isFinite(Number(raw?.seq)) ? Math.max(0, Math.floor(Number(raw.seq))) : 0, sessions }
}

let writeChain = Promise.resolve()

export async function readSoundStore() {
  return normalizeSoundStore(await readJson(soundPath(), null))
}

/**
 * 记一次需要用户注意的事件。返回是否真的记下（窗口内同类重复返回 false）。
 * fire-and-forget 调用也要安全：写盘串行且失败不外抛。
 */
export function recordNotify(sessionId, kind, { now = Date.now, cooldownMs = COALESCE_MS } = {}) {
  const sid = String(sessionId ?? '').trim()
  const eventKind = String(kind ?? '').trim()
  if (!sid || SOUND_KINDS.indexOf(eventKind) < 0) return Promise.resolve(false)
  const result = writeChain.then(async () => {
    const store = await readSoundStore()
    const bucket = store.sessions[sid] ?? { seq: store.seq, events: [] }
    const at = now()
    const last = bucket.events[bucket.events.length - 1]
    // at 存的是 ISO 字符串：比较必须 Date.parse，用 Number() 会恒得 NaN 而永远合并失败。
    const lastMs = last ? Date.parse(String(last.at)) : NaN
    if (last && last.kind === eventKind && Number.isFinite(lastMs) && at - lastMs < cooldownMs) return false
    const seq = Math.max(store.seq, bucket.seq) + 1
    store.seq = seq
    bucket.seq = seq
    bucket.events = [...bucket.events, { seq, kind: eventKind, at: nowIso() }].slice(-MAX_EVENTS)
    // 时间用调用方的时钟：测试可注入固定时间判断去重，写盘仍用 ISO 字符串。
    bucket.events[bucket.events.length - 1].at = new Date(at).toISOString()
    store.sessions[sid] = bucket
    await writeJson(soundPath(), store)
    return true
  })
  writeChain = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

/** 客户端按游标拉取增量：只回该会话、seq 大于 after 的事件。 */
export async function soundEvents(sessionId, after = 0, { limit = 50 } = {}) {
  const sid = String(sessionId ?? '').trim()
  if (!sid) return { seq: 0, events: [] }
  const store = await readSoundStore()
  const bucket = store.sessions[sid] ?? { seq: 0, events: [] }
  const cursor = Number.isFinite(Number(after)) ? Math.max(0, Math.floor(Number(after))) : 0
  const events = bucket.events.filter((event) => event.seq > cursor).slice(0, Math.max(1, Math.floor(limit)))
  return {
    seq: events.length ? events[events.length - 1].seq : cursor,
    events,
    latest: bucket.seq,
  }
}
