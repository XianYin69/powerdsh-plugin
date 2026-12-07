/**
 * Optional LLM distillation: turn a task's journal into memory nodes.
 *
 * Only runs when `distillWithLlm` is on AND the closing call supplied no nodes —
 * it costs a model call, so it is off by default and the two halves that decide
 * *what* is asked and *what* is accepted are pure and tested.
 */

/** Cap how much journal goes into the prompt: distillation is a summary, not a re-read. */
const MAX_JOURNAL_CHARS = 6000

/**
 * The prompt for one distillation call.
 *
 * @param {{task: {id: string, goal?: string}, summary?: string, journal?: string}} input
 * @returns {{system: string, messages: Array<{role: 'user', content: Array<{type: 'text', text: string}>}>}}
 */
export function buildDistillPrompt({ task, summary, journal } = {}) {
  const id = task?.id ?? 'task'
  const goal = String(task?.goal ?? '').trim() || '（未填写目标）'
  const body = String(journal ?? '').trim()
  const text = body.length > MAX_JOURNAL_CHARS ? `${body.slice(0, MAX_JOURNAL_CHARS)}\n…（流水过长，已截断）` : body
  return {
    system: [
      '你是 PowerDSH 的记忆蒸馏器。把一次任务的流水压缩成 1-4 条值得长期记住的离散事实。',
      '规则：',
      '- 一律用中文书写：标题、摘要、正文、标签全部中文。',
      '- 标题 ≤ 24 字，摘要一句话（≤ 80 字，说明结论而不是过程），正文可以给复现步骤/命令/取舍。',
      '- 只记长期有用的：设计决策、踩过的坑、验证过的命令与结论、外部约束。不要记"我打算做什么"。',
      '- 标签 1-3 个中文词。',
      '- 没有值得记的就返回 []。',
      '只输出 JSON 数组，不要解释，不要 markdown 代码块。',
      '元素形如：{"title":"…","summary":"…","tags":["…"],"body":"…"}',
    ].join('\n'),
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `任务：${id}\n目标：${goal}\n收尾结论：${String(summary ?? '').trim() || '（未填写）'}\n\n任务流水（对话与工具记录）：\n${text || '（没有流水）'}`,
          },
        ],
      },
    ],
  }
}

/** Pull the first JSON array out of a model reply, fences and prose included. */
function extractArray(text) {
  const raw = String(text ?? '').trim()
  const withoutFence = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
  const candidates = [withoutFence]
  const start = withoutFence.indexOf('[')
  const end = withoutFence.lastIndexOf(']')
  if (start >= 0 && end > start) candidates.push(withoutFence.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (Array.isArray(parsed)) return parsed
    } catch {
      /* try the next candidate */
    }
  }
  return []
}

const oneLine = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * What a model reply is allowed to become.
 *
 * Drops anything without a title and summary, trims, caps the count and the
 * field lengths — a distillation that returns junk must not corrupt the index.
 *
 * @returns {Array<{title: string, summary: string, tags: string[], body: string}>}
 */
export function parseDistilledNodes(text, { max = 4 } = {}) {
  const cap = Number(max) > 0 ? Number(max) : 4
  const nodes = []
  for (const item of extractArray(text)) {
    if (!item || typeof item !== 'object') continue
    const title = oneLine(item.title, 40)
    const summary = oneLine(item.summary, 160)
    if (!title || !summary) continue
    const tags = (Array.isArray(item.tags) ? item.tags : String(item.tags ?? '').split(/[,，]/))
      .map((tag) => oneLine(tag, 16))
      .filter(Boolean)
      .slice(0, 3)
    nodes.push({ title, summary, tags, body: String(item.body ?? '').trim().slice(0, 4000) })
    if (nodes.length >= cap) break
  }
  return nodes
}
