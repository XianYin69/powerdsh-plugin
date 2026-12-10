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

/**
 * 机械蒸馏：不调模型，直接从一轮对话正文里捞出行动事实。
 *
 * 反思路径默认先走这条：一轮里实际做过什么（改了哪些文件、跑了什么命令、踩了
 * 什么错、定下什么结论）本来就写在正文里，正则捞得出来，不值得为它花一次模型
 * 调用。只有这一轮没什么可捞（纯讨论、纯提问）才升级到模型摘要。
 *
 * 纯函数：输入 markdown，输出节点和它的行动事实，不碰文件系统。
 *
 * @param {{markdown?: string, summary?: string, fallbackTitle?: string, maxBody?: number}} input
 * @returns {{title: string, summary: string, tags: string[], body: string, facts: string[], asked: string}}
 */
export function mechanicalTurnNode({ markdown, summary = '', fallbackTitle = '', maxBody = 4000 } = {}) {
  const text = String(markdown ?? '').trim()
  const blocks = splitTurnBlocks(text)
  const asked = oneLine(firstSentence(blocks.asks[0] ?? ''), 60)
  const { files, commands, errors, decisions } = mechanicalFacts(text)
  const facts = [
    ...files.map((file) => `文件 ${file}`),
    ...commands.map((command) => `命令 ${command}`),
    ...errors.map((error) => `错误 ${error}`),
    ...decisions.map((decision) => `结论 ${decision}`),
  ]
  const title = String(fallbackTitle || (asked ? `反思：${asked}` : '反思：未完成的指令')).slice(0, 40)
  const summaryText = oneLine(summary || facts.slice(0, 3).join('；') || '（这一轮没办完，结论已记下）', 160)
  const sections = []
  if (blocks.asks.length) sections.push(`## 用户诉求\n\n${blocks.asks.join('\n\n')}`)
  if (facts.length) sections.push(`## 抽取到的事实\n\n${facts.map((fact) => `- ${fact}`).join('\n')}`)
  if (blocks.says.length) sections.push(`## 本轮回复\n\n${blocks.says.join('\n\n')}`)
  if (blocks.tools) sections.push(`工具：${blocks.tools}`)
  const cap = Number(maxBody) > 0 ? Number(maxBody) : 4000
  const body = sections.join('\n\n').trim().slice(0, cap)
  return { title, summary: summaryText, tags: ['反思', '未完成'], body, facts, asked }
}

/**
 * 一段正文里的行动事实（文件 / 命令 / 错误 / 结论）。
 *
 * 反思蒸馏与到线压缩都从「已经写下来的文本」里捞事实，共用这一份捞法，免得
 * 一处改了另一处悄悄漂。纯函数，不碰文件系统。
 */
export function mechanicalFacts(text, { files = 8, commands = 6, errors = 5, decisions = 5 } = {}) {
  const source = String(text ?? '')
  return {
    files: unique(scanPaths(source), files),
    commands: unique(scanCommands(source), commands),
    errors: unique(scanLines(source, ERROR_HINT), errors),
    decisions: unique(scanLines(source, DECISION_HINT), decisions),
  }
}

/** 把整份流水按轮切开（每段以 `### 第 N 轮 …` 开头；文件头不是轮，丢掉）。 */
export function splitJournalTurns(markdown) {
  const turns = []
  for (const part of String(markdown ?? '').split(/\n(?=### )/)) {
    const body = part.trim()
    const header = /^###\s*(.+)$/m.exec(body)
    if (!header) continue
    turns.push({ header: header[1].trim(), markdown: body })
  }
  return turns
}

/**
 * 机械蒸馏整份流水：不调模型，直接从每一轮里捞行动事实。
 *
 * 到线蒸馏以前每次都用一次模型调用把整份流水重新摘要一遍；而「改了哪些文件、
 * 跑了什么命令、踩了什么错、定下什么结论」本来就写在流水里。这里取**最新**的
 * max 轮、每轮捞够 minFacts 条才留一条节点；标题只由轮号和这一轮的诉求拼成，
 * 同一轮重蒸会落到同一个文件（writeNode 按「标题+当天」去重），不会越积越多。
 * 整份流水都没得捞时返回空数组，调用方再升级到模型。
 */
export function mechanicalJournalNodes(markdown, { max = 4, minFacts = 2, summary = '' } = {}) {
  const cap = Number(max) > 0 ? Number(max) : 4
  const min = Number(minFacts) > 0 ? Number(minFacts) : 2
  const nodes = []
  const turns = splitJournalTurns(markdown)
  for (let index = turns.length - 1; index >= 0 && nodes.length < cap; index -= 1) {
    const turn = turns[index]
    const node = mechanicalTurnNode({ markdown: turn.markdown, summary })
    if (node.facts.length < min) continue
    const number = (/^第\s*(\d+)\s*轮/.exec(turn.header) ?? [])[1]
    const head = number ? `第 ${number} 轮` : turn.header
    nodes.push({
      title: oneLine(`中途蒸馏：${head}${node.asked ? ` · ${node.asked}` : ''}`, 40),
      summary: node.summary,
      tags: ['中途蒸馏'],
      body: node.body,
    })
  }
  return nodes
}

const ERROR_HINT = /(?:^|\s)(?:Error|error:|TypeError|ReferenceError|SyntaxError)|\b失败\b|\b报错\b|exit code [1-9]|不通过/
const DECISION_HINT = /决定|结论|根因|改成|采用|选(?:择)?了|坑|教训|原因(?:是|：)/
const COMMAND_HEADS = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'node', 'git', 'python', 'python3', 'pip', 'curl',
  'bash', 'sh', 'zsh', 'make', 'cargo', 'go', 'dotnet', 'pwsh', 'powershell',
  'docker', 'kubectl', 'rg', 'grep', 'sed', 'awk', 'tsc', 'vitest', 'jest', 'pytest',
])

/** 把 renderTurn 的 markdown 拆成「用户说了什么 / 助手说了什么 / 跑过哪些工具」。 */
function splitTurnBlocks(text) {
  const asks = []
  const says = []
  let tools = ''
  let speaker = ''
  let buffer = []
  const flush = () => {
    const body = buffer.join('\n').trim()
    buffer = []
    if (!body) return
    if (speaker === '助手') says.push(body)
    else if (speaker) asks.push(body)
  }
  for (const line of String(text).split(/\r?\n/)) {
    if (/^###\s*第\s*\d+\s*轮/.test(line)) {
      flush()
      speaker = ''
      continue
    }
    const speakerMatch = /^\*\*(用户(?:（自动续推）)?|助手)\*\*[：:]\s*(.*)$/.exec(line)
    if (speakerMatch) {
      flush()
      speaker = speakerMatch[1]
      if (speakerMatch[2]) buffer.push(speakerMatch[2])
      continue
    }
    const toolsMatch = /^工具[：:]\s*(.+)$/.exec(line)
    if (toolsMatch) {
      flush()
      tools = toolsMatch[1].trim()
      continue
    }
    buffer.push(line)
  }
  flush()
  return { asks, says, tools }
}

/** 文件路径：先剔掉 URL，再捞「带目录分隔符且有扩展名」的 token。 */
function scanPaths(text) {
  const source = String(text).replace(/https?:\/\/\S+/g, ' ')
  const found = []
  const re = /(?:^|[\s(`'"（【:：,，、])((?:[A-Za-z]:)?[A-Za-z0-9_@.-]+(?:[\\/][A-Za-z0-9_@.-]+)+\.[A-Za-z][A-Za-z0-9]{0,7})/gm
  for (const match of source.matchAll(re)) found.push(match[1])
  return found
}

/** 命令：围栏代码块里的行，以及以 $ 开头的行，只认首词在白名单里的。 */
function scanCommands(text) {
  const candidates = []
  for (const block of String(text).matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    for (const line of block[1].split(/\r?\n/)) candidates.push(line.trim().replace(/^[$#>]\s*/, ''))
  }
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('$ ')) candidates.push(trimmed.slice(2).trim())
  }
  return candidates.filter((line) => line && line.length <= 160 && COMMAND_HEADS.has(line.split(/\s+/)[0]))
}

/** 逐行挑出符合提示词的行（错误、结论），去掉列表符号并压成一行。 */
function scanLines(text, hint) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*+]\s+/, ''))
    .filter((line) => line && line.length <= 200 && hint.test(line))
    .map((line) => oneLine(line, 200))
}

/** 保序去重 + 截断。 */
function unique(list, cap) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    const value = String(item).trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= cap) break
  }
  return out
}

/** 第一句：够当标题就行，问号句号换行都算断点。 */
function firstSentence(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  const stop = value.search(/[。！？!?]/)
  return (stop >= 0 ? value.slice(0, stop) : value).trim()
}

