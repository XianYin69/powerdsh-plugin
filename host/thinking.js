/**
 * 简化思维链：把「少想、想完就停、别反复论证」写成一段可注入的系统提示。
 * 纯文本 + 纯函数，零模型调用。
 */

const RULES = [
  '- 已经有结论就停：不重述、不复述、不把同一件事论证第二遍。',
  '- 同一事实不重复推理；换角度之前先问「新信息在哪」，没有新信息就按原结论走。',
  '- 计划只写一行；调用工具前不预演工具会返回什么。',
  '- 不写「让我再想想」「等等」「换个角度看」这类空转段落。',
  '- 长任务先给结论再给理由；能直接动手就不要先长篇分析。',
  '- 安全警告与不可逆操作的确认照常给，不因省字而省略。',
].join('\n')

/** 注入用的整段文案（标题 + 规则）。 */
export function thinkingPromptSection() {
  return '## 简化思考（默认开）\n' + RULES
}

/** 单行的强约束版：给需要极短提示的场合。 */
export function thinkingShortLine() {
  return '思考要短：有结论就停，不重复论证，不空转。'
}

/** 估算「思考占比」：给定推理 token 与输出 token，返回 0..1 或 null。 */
export function thinkingShare(reasoningTokens, outTokens) {
  const r = Number(reasoningTokens) || 0
  const o = Number(outTokens) || 0
  if (r <= 0 || r + o <= 0) return null
  return r / (r + o)
}