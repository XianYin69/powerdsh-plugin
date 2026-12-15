/**
 * 标题相似度：巩固（合并）、顺应（矛盾检测）、写入查重共用同一套口径。
 *
 * 单独成文件是为了避开 memory.js ↔ consolidate.js 的循环依赖：两边都要用这两个
 * 函数，而 consolidate 又要用 memory 的读写。
 */

/** 标题词元：拉丁词 + 中文二元组，去掉日期前缀（与检索口径一致）。 */
export function titleTokens(title) {
  const text = String(title ?? '')
    .toLowerCase()
    .replace(/^\d{4}-\d{2}-\d{2}(?:-\d{1,3})?\s*[-_:·]?\s*/u, '')
  const latin = text.match(/[a-z0-9_]{2,}/g) ?? []
  const cjk = []
  for (const run of text.match(/[\u3400-\u9fff]+/g) ?? []) {
    for (let i = 0; i < run.length - 1; i += 1) cjk.push(run.slice(i, i + 2))
    if (run.length === 1) cjk.push(run)
  }
  return [...new Set([...latin, ...cjk])]
}

export function jaccard(left, right) {
  const a = new Set(left)
  const b = new Set(right)
  if (!a.size || !b.size) return 0
  let hit = 0
  for (const token of a) if (b.has(token)) hit += 1
  return hit / (a.size + b.size - hit)
}

/**
 * 新任务判定：本轮用户指令与上一轮用户指令零分词重合即视为换话题。
 * 纯确定性、零模型调用；自动续推的轮次不算新任务（那是同一件事的继续）。
 */
export function isNewTopic(currentUser, previousUser) {
  const a = titleTokens(currentUser)
  const b = titleTokens(previousUser)
  return a.length > 0 && b.length > 0 && jaccard(a, b) === 0
}
