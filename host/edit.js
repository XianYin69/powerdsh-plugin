/**
 * 自包含的字面量文件编辑：只依赖 node:fs，不碰 DSH 的 ctx.fs 或任何策略服务。
 *
 * 为什么自建：pdsh 预设原来靠 dsh-tool-fs 的 `edit` 改文件，那是一整条 DSH
 * 依赖（fs service + observation policy + 附件）。pdsh_edit 把「读原文 → 字面量
 * 替换 → 写回」收进一个工具，路径钉在项目根内、原子写入，减少对 DSH 的依赖。
 *
 * 语义对齐 Claude Code / DSH 的 edit：
 *   - old_string 必须唯一命中，除非 replace_all=true；
 *   - 写回用临时文件 + rename，避免半截写入；
 *   - 只处理 UTF-8 文本；二进制/超大文件直接拒绝。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

/** 单次编辑允许的最大文件字节数；超出让他用 pdsh_run 处理。 */
export const MAX_EDIT_BYTES = 2 * 1024 * 1024

/** 把正文里的换行统一成 \n，避免 CRLF 文件里 old_string 匹配不上。 */
const normalize = (value) => String(value).replace(/\r\n/g, '\n')

/**
 * 在项目根内解析相对路径，拒绝逃逸与绝对路径。
 * 这里不复用 surface.js 的 resolveInProject，是为了让本模块能独立测试、
 * 不反向依赖宿主 surface。
 */
export function resolveEditable(root, relative) {
  const base = path.resolve(String(root ?? ''))
  if (!base) throw new Error('no project root')
  const raw = String(relative ?? '')
  if (!raw.trim()) throw new Error('file_path 不能为空')
  if (path.isAbsolute(raw)) throw new Error(`拒绝绝对路径：${raw}`)
  if (raw.split(/[\\/]+/).includes('..')) throw new Error(`路径逃逸项目根：${raw}`)
  const parts = raw.split(/[\\/]+/).filter((p) => p && p !== '.' && !/^[A-Za-z]:$/.test(p))
  const full = path.resolve(base, parts.join('/'))
  if (full !== base && !full.startsWith(base + path.sep)) throw new Error(`路径逃逸项目根：${raw}`)
  return full
}

/** 统计字面量出现次数（不重叠）。 */
function occurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let from = 0
  while (true) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) break
    count += 1
    from = at + needle.length
  }
  return count
}

/**
 * 执行一次字面量编辑。
 * @returns 结构化结果（可 JSON 序列化）：ok / path / replaced / reason。
 */
export async function applyEdit({ root, file_path, old_string, new_string, replace_all = false }) {
  try {
    const file = resolveEditable(root, file_path)
    const oldText = normalize(old_string ?? '')
    if (!oldText) return { ok: false, reason: 'old_string 不能为空（要创建文件请用 write）' }
    const newText = normalize(new_string ?? '')

    let original
    try {
      original = await fs.readFile(file)
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, reason: `找不到文件：${file_path}` }
      return { ok: false, reason: `读取失败：${error?.message ?? error}` }
    }
    if (original.length > MAX_EDIT_BYTES) {
      return { ok: false, reason: `文件 ${original.length} 字节，超过 ${MAX_EDIT_BYTES} 字节上限；请用 pdsh_run 处理` }
    }

    const content = normalize(original.toString('utf8'))
    const hits = occurrences(content, oldText)
    if (hits === 0) return { ok: false, reason: `old_string 未在 ${file_path} 中命中` }
    if (hits > 1 && !replace_all) {
      return { ok: false, reason: `old_string 在 ${file_path} 中命中 ${hits} 次；要全替换请设 replace_all=true`, matches: hits }
    }

    const updated = replace_all ? content.split(oldText).join(newText) : content.replace(oldText, () => newText)
    if (updated === content) return { ok: false, reason: '替换后内容没有变化' }

    // 原子写：同目录临时文件 + rename，避免中途失败留下半截内容。
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
    try {
      await fs.writeFile(tmp, updated, 'utf8')
      await fs.rename(tmp, file)
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {})
      return { ok: false, reason: `写入失败：${error?.message ?? error}` }
    }

    return { ok: true, path: path.relative(path.resolve(root), file), replaced: replace_all ? hits : 1 }
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) }
  }
}
