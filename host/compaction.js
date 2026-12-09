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
  // Balance per index, so a candidate cut can be checked cheaply.
  let balance = 0
  const balanced = []
  for (let i = 0; i < list.length; i += 1) {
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
    for (let i = Math.min(limit, list.length - 1) - 1; i >= minNodes - 1; i -= 1) {
      if (!balanced[i]) continue
      // The surface does not necessarily ascend: the protected system head sits at
      // index 0 with the newest seq, so a slice can start after it ends. A range
      // like that is rejected by the loader — refuse here instead of writing it.
      if (!(Number(list[0]) < Number(list[i]))) return null
      return { start: list[0], end: list[i], shadowedSeqs: list.slice(0, i + 1), retained: list.length - (i + 1) }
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
  const joined = parts.join('\n\n')
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n…（已截断）` : joined
}

const newId = (prefix) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

/**
 * Fold one range of a live session into a summary message.
 *
 * @param {object} deps
 * @param {object} deps.session   live Session (append/snapshotEvents/surface)
 * @param {(input:{provider:string,model:string,system:string,prompt:string,signal:AbortSignal}) => Promise<string>} deps.summarize
 * @param {(input:{text:string}) => Promise<string>|string} [deps.fallback]  mechanical summary used when the model call fails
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
  protectedSeqs = [],
  signal,
} = {}) {
  if (!session || typeof session.append !== 'function') return { ok: false, reason: 'no-session' }
  if (typeof summarize !== 'function') return { ok: false, reason: 'no-summarizer' }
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
    // The fold must not hinge on the model call: a summariser that stops with an
    // error (measured: `summariser stopped: error`) would otherwise leave the
    // window full forever. Fall back to a mechanical extract so the surface still
    // shrinks, and say which one was used.
    let summary = ''
    let summaryKind = 'llm'
    let summaryError = null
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
    const summaryProvider = provider || 'local'
    const summaryModel = model || 'extractive'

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
