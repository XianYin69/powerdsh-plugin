/**
 * 注入瘦身：把记忆目录做**确定性**裁剪。
 *
 * 关键约束：不许每轮变。记忆段是系统提示的前缀，一旦随用户提问变化，
 * 上游前缀缓存就整段失效——省下的目录 token 还不够赔缓存。所以这里只做
 * 与「目录内容」有关的裁剪：同标题去重（保留最新）、超过上限按近期保留。
 * 同样的节点集合永远给同样的输出。
 */

/** 去掉日期前缀与标点后的比较键（与 memory_merge 的口径一致）。 */
export function titleKey(title) {
  return String(title ?? '')
    .replace(/^\s*\d{4}-\d{2}-\d{2}[-\s]*/, '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim()
}

/**
 * 同标题只留一条：entries 预期是「近期在前」，所以先出现的就是最新的。
 */
export function dedupeByTitle(entries) {
  const seen = new Set()
  const out = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const key = titleKey(entry?.title) || String(entry?.id ?? '')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

/**
 * 目录瘦身：先去重，再按 maxEntries 截断（近期优先）。
 * 返回 { entries, dropped } —— dropped 用来在目录里如实说明少了几条。
 */
export function slimDirectory(entries, { maxEntries = 40 } = {}) {
  const all = Array.isArray(entries) ? entries : []
  const deduped = dedupeByTitle(all)
  const limit = Math.max(1, Number(maxEntries) || 40)
  const kept = deduped.slice(0, limit)
  return { entries: kept, dropped: all.length - kept.length, deduped: all.length - deduped.length }
}

/** 估算目录的 token 成本，给面板与测试用。 */
export function estimateDirectoryTokens(lines) {
  const text = (Array.isArray(lines) ? lines : []).join('\n')
  // 与 core.estimateTokens 同口径：约 4 字符 1 token，按非空白字符更保守。
  const chars = text.replace(/\s+/g, ' ').length
  return Math.ceil(chars / 4)
}