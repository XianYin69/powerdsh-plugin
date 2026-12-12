/**
 * PowerDSH as the compaction backend.
 *
 * The platform's compaction service is a swappable slot; this profile has no
 * implementation installed, so the plugin does the work itself instead of
 * degrading to "record that we wanted to".
 *
 * The protocol (read off DSH's own format table and its basic backend):
 *   1. `compaction/start   { compactionId, turn }`          — the durable lock
 *   2. one `user/message` whose surfaceOp replaces the range — the summary
 *   3. `compaction/summary { compactionId, summary, shadowedRange, shadowedSeqs,
 *                            shadowedTokenCount, provider, model }`
 *   4. `compaction/end     { compactionId, turn [, error] }`
 *
 * Safety rules, because this rewrites the session surface:
 *   - only a cut whose tool-call/result balance is zero is allowed (an unbalanced
 *     replace orphans a tool call and breaks cold restore)
 *   - the tail is retained, so the newest context always survives
 *   - any failure appends `compaction/end { error }` and returns null
 */

import { compressText } from './compress.js'
import { mechanicalFacts } from './distill.js'

/** Tool-pair balance contribution of one surface event. */
export function eventDelta(event) {
  const type = event?.type
  if (type === 'assistant/message') {
    const content = event?.data?.message?.content
    const blocks = Array.isArray(content) ? content : []
    return blocks.filter((block) => block?.type === 'tool-call').length
  }
  if (type === 'tool/result') return -1
  return 0
}

/**
 * Choose the range to fold away.
 *
 * @param {object} input
 * @param {number[]} input.seqs   visible surface seqs, in surface order
 * @param {Map<number, number>|object} input.delta  per-seq balance contribution
 * @param {number} [input.retainTail] events kept verbatim at the tail
 * @param {number} [input.minNodes]   refuse to compact fewer than this
 * @returns {{start:number,end:number,shadowedSeqs:number[]}|null}
 */
export function pickCompactionRange({ seqs, delta, retainTail = 24, minNodes = 12 } = {}) {
  const list = Array.isArray(seqs) ? seqs : []
  if (list.length < minNodes) return null
  const ofSeq = (seq) => {
    const value = delta instanceof Map ? delta.get(seq) : delta?.[seq]
    return Number(value) || 0
  }
  // The surface does not ascend from index 0: the re-rendered protected system head
  // keeps the NEWEST seq at the front, and nodes appended right after it can do the
  // same (measured on a real log: [4292, 4392, 4274, 4278, …]). A fold must be a
  // contiguous ascending slice, so it starts at the longest ascending suffix; the
  // misordered prefix stays visible and is never shadowed. Giving up on the first
  // such prefix (the old rule) made every compaction report "no-safe-range".
  let base = 0
  for (let i = list.length - 2; i >= 0; i -= 1) {
    if (!(Number(list[i]) < Number(list[i + 1]))) {
      base = i + 1
      break
    }
  }
  // Balance per index, so a candidate cut can be checked cheaply. Only the folded
  // span has to balance — that is the invariant a cut must keep.
  let balance = 0
  const balanced = []
  for (let i = 0; i < list.length; i += 1) {
    if (i < base) {
      balanced.push(false)
      continue
    }
    balance += ofSeq(list[i])
    balanced.push(balance === 0)
  }
  // Prefer keeping the whole tail. A long turn can leave no balanced cut that far
  // back, so relax the retained tail step by step instead of giving up: folding
  // less recent history is worse than not compacting at all, but far better than
  // letting the window overflow.
  const tails = [Math.max(1, retainTail), Math.max(1, Math.floor(retainTail / 2)), 1]
  for (const tail of tails) {
    const limit = list.length - tail
    for (let i = Math.min(limit, list.length - 1) - 1; i >= base + minNodes - 1; i -= 1) {
      if (!balanced[i]) continue
      // start must stay strictly older than end, or the loader refuses the range.
      if (!(Number(list[base]) < Number(list[i]))) continue
      return { start: list[base], end: list[i], shadowedSeqs: list.slice(base, i + 1), retained: list.length - (i + 1) }
    }
  }
  return null
}

/** Plain text of the events inside a range, for the summariser. */
export function rangeText(events, maxChars = 24000) {
  const parts = []
  for (const event of Array.isArray(events) ? events : []) {
    const type = event?.type
    if (type === 'user/message' || type === 'assistant/message') {
      const message = type === 'user/message' ? event.data : event.data?.message
      const blocks = Array.isArray(message?.content) ? message.content : []
      const text = blocks
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text.trim())
        .filter(Boolean)
        .join('\n')
      if (text) parts.push(`${type === 'user/message' ? '用户' : '助手'}：${text}`)
    } else if (type === 'tool/call') {
      parts.push(`工具调用：${event?.data?.name ?? '?'}`)
    }
  }
  // 送给压缩模型的文本同样先做确定性折叠：日志型区间重复很多，且这一步不花钱。
  const { text } = compressText(parts.join('\n\n'))
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…（已截断）` : text
}

/** 压成一行并截断：摘要里的摘录不能带出换行，省 token 也更整齐。 */
function oneLine(value, cap = 200) {
  const line = String(value ?? '').replace(/\s+/g, ' ').trim()
  return line.length > cap ? `${line.slice(0, cap)}…` : line
}

/** 第一句（到句末标点为止）：把一条用户诉求压短成能进摘要的一句。 */
function firstSentence(value, cap = 120) {
  const line = String(value ?? '').replace(/\s+/g, ' ').trim()
  const stop = line.search(/[。！？!?]/)
  return oneLine(stop >= 0 ? line.slice(0, stop + 1) : line, cap)
}

/**
 * 到线压缩的确定性摘要：不调模型。
 *
 * 折叠区间里的「用户提过什么 / 改了哪些文件 / 跑了什么命令 / 踩了什么错 / 定下
 * 什么结论」都能用正则捞出来，不值得为它花一次模型调用。为了不丢最新的东西，
 * 头部和尾部各带一段原文——头部多半是背景，尾部才是刚定下的结论；截断从尾部
 * 砍起，因为最值钱的事实排在最前面。
 *
 * @param {string} text 被折叠区间的正文（rangeText 已经压过一遍）
 * @param {{maxChars?: number, userLimit?: number, headChars?: number, tailChars?: number}} [options]
 * @returns {string} 摘要正文；text 为空时返回空串（调用方按失败处理）
 */
/**
 * 压缩检查点节点（纯函数）：折叠成功后把摘要落成一条记忆节点。
 * 同一天同一任务用同一个 id，所以重压覆盖同一条，不堆垃圾；换任务/换日期才是新节点。
 */
export function checkpointNode({ taskId = 'ad-hoc', result = {}, summary = '', now = new Date() } = {}) {
  const stamp = (now instanceof Date ? now : new Date(now)).toISOString()
  const shadows = Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0
  const tokens = Number(result.shadowedTokenCount ?? 0) || 0
  const kind = String(result.summaryKind ?? 'mechanical')
  return {
    id: `${stamp.slice(0, 10)}-压缩检查点-${taskId}`,
    title: `压缩检查点 ${taskId}`,
    summary: `折叠 ${shadows} 条事件（约 ${tokens} tokens），摘要方式 ${kind}`,
    tags: ['压缩检查点'],
    body: summary ? `摘要方式：${kind}\n\n${summary}` : '（这次没有捕获到摘要文本）',
  }
}

export function mechanicalCompactionSummary(
  text,
  { maxChars = 2000, userLimit = 8, headChars = 400, tailChars = 600 } = {},
) {
  const source = String(text ?? '').trim()
  if (!source) return ''
  const cap = Number(maxChars) > 0 ? Number(maxChars) : 2000
  const asks = []
  for (const match of source.matchAll(/^用户[：:]\s*(.+)$/gm)) {
    const ask = firstSentence(match[1])
    if (ask && !asks.includes(ask)) asks.push(ask)
    if (asks.length >= userLimit) break
  }
  const facts = mechanicalFacts(source)
  const factLines = [
    ...facts.files.map((file) => `文件 ${file}`),
    ...facts.commands.map((command) => `命令 ${command}`),
    ...facts.errors.map((error) => `错误 ${error}`),
    ...facts.decisions.map((decision) => `结论 ${decision}`),
  ]
  const sections = ['（机械摘要：折叠这一步没有调用模型，以下是确定性规则从被折叠的历史里抽出的事实）']
  if (asks.length) sections.push(`## 用户提过\n\n${asks.map((ask) => `- ${ask}`).join('\n')}`)
  if (factLines.length) sections.push(`## 抽到的事实\n\n${factLines.map((line) => `- ${line}`).join('\n')}`)
  sections.push(`## 区间结尾（原文）\n\n${oneLine(source.slice(-tailChars), tailChars)}`)
  sections.push(`## 区间开头（原文）\n\n${oneLine(source.slice(0, headChars), headChars)}`)
  const out = sections.join('\n\n').trim()
  return out.length > cap ? `${out.slice(0, cap).trimEnd()}…（机械摘要已截断）` : out
}

const newId = (prefix) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

/**
 * Fold one range of a live session into a summary message.
 *
 * @param {object} deps
 * @param {object} deps.session   live Session (append/snapshotEvents/surface)
 * @param {(input:{provider:string,model:string,system:string,prompt:string,signal:AbortSignal}) => Promise<string>} deps.summarize
 * @param {(input:{text:string}) => Promise<string>|string} [deps.fallback]  mechanical summary: the whole fold when `mechanicalFirst`, otherwise the fallback for a failed model call
 * @param {boolean} [deps.mechanicalFirst]  fold with the mechanical summary and never call the model
 * @param {string} deps.provider
 * @param {string} deps.model
 * @param {number} [deps.retainTail]
 * @param {number} [deps.minNodes]
 * @param {number|null} [deps.turn]  the open turn, or null between turns
 * @param {AbortSignal} [deps.signal]
 */
export async function performCompaction({
  session,
  summarize,
  provider,
  model,
  retainTail = 24,
  minNodes = 12,
  turn = null,
  fallback,
  mechanicalFirst = false,
  protectedSeqs = [],
  signal,
} = {}) {
  if (!session || typeof session.append !== 'function') return { ok: false, reason: 'no-session' }
  // A mechanical fold needs no summariser — the deterministic `fallback` IS the
  // summary, so a profile with no llm service can still fold its surface.
  if (typeof summarize !== 'function' && !(mechanicalFirst && typeof fallback === 'function')) {
    return { ok: false, reason: 'no-summarizer' }
  }
  // A compaction that runs between turns (the turn/end hook) has no open turn to
  // name. Recording the finished turn number makes the durable log unloadable:
  // the loader's assertCompactionTurn compares the owner with the *open* turn and
  // rejects the whole session ("compaction/start does not match the open turn").
  const ownerTurn = Number.isSafeInteger(turn) ? turn : null
  // DSH protects the first system/message as the *system head*: nothing may
  // replace or shadow it, and folding it makes the log unloadable (measured:
  // "compaction cannot shadow the protected system head"). Never offer it.
  const protectedSet = new Set((Array.isArray(protectedSeqs) ? protectedSeqs : []).map(Number))
  const nodes = (Array.isArray(session.surface?.nodes) ? session.surface.nodes : []).filter(
    (seq) => !protectedSet.has(Number(seq)),
  )
  const bySeq = new Map()
  for (const event of session.snapshotEvents(0, session.seq) ?? []) bySeq.set(Number(event.seq), event)
  const delta = new Map()
  for (const [seq, event] of bySeq) delta.set(seq, eventDelta(event))

  const range = pickCompactionRange({ seqs: nodes.map(Number), delta, retainTail, minNodes })
  if (!range) return { ok: false, reason: 'no-safe-range' }
  if (range.shadowedSeqs.some((seq) => protectedSet.has(Number(seq)))) return { ok: false, reason: 'protected-head' }

  const events = range.shadowedSeqs.map((seq) => bySeq.get(seq)).filter(Boolean)
  const text = rangeText(events)
  if (!text.trim()) return { ok: false, reason: 'empty-range' }

  const compactionId = newId('c')
  const startEvent = session.append('compaction/start', { compactionId, turn: ownerTurn })
  try {
    signal?.throwIfAborted?.()
    // Which summary lands, in order of preference:
    //   · `mechanicalFirst` (the host default): never spend a model call on the
    //     fold — the deterministic extract carries the facts, and the facts were
    //     already distilled into memory nodes just before this ran;
    //   · the model, when the project turned the mechanical default off;
    //   · the mechanical extract again when that model call fails (measured:
    //     `summariser stopped: error` used to leave the window full forever).
    let summary = ''
    let summaryKind = 'llm'
    let summaryError = null
    if (mechanicalFirst && typeof fallback === 'function') {
      summary = String((await fallback({ text })) ?? '').trim()
      summaryKind = 'mechanical'
      if (!summary) throw new Error('mechanical summary was empty')
    } else {
      try {
        summary = String(
          (await summarize({
            provider,
            model,
            system:
              '你在为一段对话做压缩摘要。只保留之后还用得上的东西：目标、已经做成的结论、关键取舍与原因、还没解决的问题、必须遵守的约束。用中文，300-600 字，不要寒暄，不要复述过程。',
            prompt: `以下是需要折叠的对话历史：\n\n${text}`,
            signal,
          })) ?? '',
        ).trim()
      } catch (error) {
        summaryError = String(error?.message ?? error)
      }
      if (!summary) {
        const alternative =
          typeof fallback === 'function' ? String((await fallback({ text })) ?? '').trim() : ''
        if (!alternative) throw new Error(summaryError ?? 'summary was empty')
        summary = alternative
        summaryKind = 'fallback'
      }
    }
    // Honest provenance: a mechanical extract did not come from the session’s
    // route, so it must not be labelled with its provider/model.
    const mechanicalSummary = summaryKind !== 'llm'
    const summaryProvider = mechanicalSummary ? 'local' : provider || 'local'
    const summaryModel = mechanicalSummary ? 'extractive' : model || 'extractive'

    const shadowedTokenCount = Math.ceil(text.length / 3)
    // DSH's own backend appends the summary FIRST — while the folded span is
    // still the current surface — and only then the checkpoint that replaces it:
    //   · `compaction/summary.shadowedSeqs` must be an exact *current* span
    //     (assertCurrentSurfaceSpan), so replacing first makes it unreachable;
    //   · the replacing message must carry `sourceEventSeqs` covering every
    //     shadowed node, or the append is refused with "surface replace:
    //     sourceEventSeqs must include every shadowed surface node".
    // Both were measured on a live session: the failure lands in
    // `compaction/end { error }` and nothing is folded.
    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: summary }],
      shadowedRange: { start: range.start, end: range.end },
      shadowedSeqs: range.shadowedSeqs,
      shadowedTokenCount,
      provider: summaryProvider,
      model: summaryModel,
    })
    const sources = [...new Set([startEvent?.seq, summaryEvent?.seq, ...range.shadowedSeqs])]
      .filter((seq) => Number.isSafeInteger(seq))
    session.append(
      'user/message',
      {
        id: newId('msg'),
        role: 'user',
        content: [{ type: 'text', text: `（上下文已压缩，以下是此前对话的摘要）\n\n${summary}` }],
        source: { kind: 'compact-checkpoint', compactionId },
      },
      // The intent carries the span and the provenance together: a bare
      // { surfaceOp } is refused ("requires a surfaceOp marker" is the older,
      // weaker check; the provenance list is what the surface gate demands).
      {
        surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
        sourceEventSeqs: sources,
      },
    )
    session.append('compaction/end', { compactionId, turn: ownerTurn })
    return {
      ok: true,
      compactionId,
      summaryKind,
      summaryError,
      summarySeq: summaryEvent?.seq ?? null,
      startSeq: range.start,
      endSeq: range.end,
      shadowedSeqs: range.shadowedSeqs,
      shadowedTokenCount,
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    try {
      session.append('compaction/end', { compactionId, turn: ownerTurn, error: message })
    } catch {
      /* the lock is best-effort here */
    }
    return { ok: false, reason: 'failed', error: message }
  }
}
