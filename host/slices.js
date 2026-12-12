/**
 * 子智能体分片提示的压缩（纯函数，离线）。
 *
 * 分片提示只该带「3 行目标 + 文件清单 + 验收命令」：把整段需求抄进每个子会话，
 * 等于让每个子智能体都为同一段背景付一次钱。原文不丢——传 `compact:false` 或
 * 直接看主线的 pdsh_fanout 返回。
 */
export const SLICE_GOAL_CHARS = 360
export const SLICE_SCOPE_CHARS = 600

export function compactGoal(goal, { maxChars = SLICE_GOAL_CHARS } = {}) {
  const lines = String(goal ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 3)
  const joined = lines.join('\n')
  const limit = Math.max(40, Number(maxChars) || SLICE_GOAL_CHARS)
  return joined.length > limit ? `${joined.slice(0, limit - 1)}…` : joined
}

export function compactScope(scope, { maxChars = SLICE_SCOPE_CHARS } = {}) {
  const text = String(scope ?? '').trim()
  if (!text) return '（没写范围：按目标自己判断，只改这一片要用的文件）'
  const limit = Math.max(60, Number(maxChars) || SLICE_SCOPE_CHARS)
  if (text.length <= limit) return text
  return `${text.slice(0, limit - 1)}…（原文 ${text.length} 字，已截断）`
}

/**
 * 一片子智能体的完整提示。
 * compact（默认）只保留目标/范围/文件/验收四块 + 一条硬约束；
 * 非 compact 保留旧版十行长提示。
 */
export function slicePrompt({ goal, scope, files, acceptance, root, taskId = 'ad-hoc', index = 1, compact = true } = {}) {
  const range = files ? String(files).trim() : '（不限；只改这一片需要的文件）'
  const verify = acceptance ? String(acceptance).trim() : '主线会跑项目自检；你给出可复现的验证命令即可'
  if (!compact) {
    return [
      `你是 PowerDSH 的子智能体（${taskId} / 第 ${index} 片），只负责这一片，不参与整体编排。`,
      `项目根目录：${root}`,
      `总目标：${String(goal ?? '')}`,
      `你这一片：${String(scope ?? '')}${files ? `\n- 允许改动的范围：${files}` : ''}`,
      '硬约束：',
      '- 只改这一片需要的文件；不要 git commit、不要调用 pdsh_task_done，主线负责提交与蒸馏。',
      '- 不要复述整个仓库结构，不要贴完整文件内容。',
      '- 结束时只回 5 行以内：做了什么 / 改了哪些文件 / 怎么验证的 / 风险 / 需要主线决定的事。',
    ].join('\n')
  }
  return [
    `PowerDSH 子智能体 · ${taskId} · 第 ${index} 片（只做这一片）`,
    `目标：${compactGoal(goal)}`,
    `这一片：${compactScope(scope)}`,
    `文件：${range}`,
    `验收：${verify}`,
    '回 5 行以内（做了什么/改了哪些文件/怎么验证/风险/待决定）；不要 git commit、不要 pdsh_task_done、不要贴整文件。',
  ].join('\n')
}
