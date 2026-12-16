/**
 * 自包含的 UTF-8 文本读取：只依赖 node:fs，不碰 DSH 的 ctx.fs 或任何策略服务。
 *
 * 为什么自建：pdsh_edit 只写不读，读取原来全靠宿主自带的 read。pdsh_read 把
 * 「按行号读一段」收进插件：路径钉在项目根内、行号格式与宿主 read 一致
 * （右对齐行号 + \t）、支持 offset/limit，二进制/超大文件直接拒绝。
 * 与 pdsh_edit 共用 resolveEditable，行为对称：读和写都限定在项目根内。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { MAX_EDIT_BYTES, resolveEditable } from './edit.js'

/** 单次读取允许的最大文件字节数；超出让他用 pdsh_run 处理。 */
export const MAX_READ_BYTES = MAX_EDIT_BYTES
/** 返回正文的默认字符上限；截断时标 truncated，可用 maxChars 调。 */
export const DEFAULT_READ_CHARS = 40000
/** 前 8KB 出现 NUL 字节就按二进制拒绝。 */
const SNIFF_BYTES = 8 * 1024

export function normalizeOffset(value) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return 1
  return Math.max(1, n)
}

export function normalizeLimit(value) {
  if (value === undefined || value === null || value === '') return null
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n <= 0) return null
  return n
}

/** 行号格式与宿主 read 对齐：右对齐到行号最大宽度 + \t + 原文（去掉行尾 \r）。 */
export function renderNumberedLines(lines, from) {
  const to = from + lines.length - 1
  const width = Math.max(6, String(to).length)
  return lines
    .map((line, i) => `${String(from + i).padStart(width)}\t${line.replace(/\r$/, '')}`)
    .join('\n')
}

/**
 * 读一个 UTF-8 文本文件的指定行段。
 * @returns 结构化结果（可 JSON 序列化）：ok / path / totalLines / from / to / text / truncated / reason。
 */
export async function readText({ root, file_path, offset = 1, limit, maxChars = DEFAULT_READ_CHARS } = {}) {
  try {
    const file = resolveEditable(root, file_path)
    const from = normalizeOffset(offset)
    const cap = normalizeLimit(limit)
    const charCap = Math.max(0, Math.floor(Number(maxChars) || DEFAULT_READ_CHARS))

    let raw
    try {
      raw = await fs.readFile(file)
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, reason: `找不到文件：${file_path}` }
      return { ok: false, reason: `读取失败：${error?.message ?? error}` }
    }
    if (raw.length > MAX_READ_BYTES) {
      return { ok: false, reason: `文件 ${raw.length} 字节，超过 ${MAX_READ_BYTES} 字节上限；请用 pdsh_run 处理` }
    }
    if (raw.subarray(0, Math.min(SNIFF_BYTES, raw.length)).includes(0)) {
      return { ok: false, reason: `疑似二进制文件，pdsh_read 只读 UTF-8 文本：${file_path}` }
    }

    // 空文件 0 行；非空文件结尾换行只算行界不是一行内容。
    const allLines = raw.length === 0 ? [] : raw.toString('utf8').split('\n')
    if (allLines.length > 1 && allLines[allLines.length - 1] === '') allLines.pop()
    const totalLines = allLines.length
    if (from > totalLines) {
      return { ok: true, path: path2(root, file), totalLines, from, to: from - 1, text: '', truncated: false }
    }
    const end = cap === null ? totalLines : Math.min(totalLines, from + cap - 1)
    const slice = allLines.slice(from - 1, end)
    let text = renderNumberedLines(slice, from)
    let truncated = false
    if (text.length > charCap) {
      text = `${text.slice(0, charCap)}\n…（已截断，原 ${text.length} 字符；用 maxChars 调大或缩小行段）`
      truncated = true
    }
    return { ok: true, path: path2(root, file), totalLines, from, to: from + slice.length - 1, text, truncated }
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) }
  }
}

/** 返回给调用方的路径：相对项目根（与 pdsh_edit 返回形状一致）。 */
const path2 = (root, file) => path.relative(path.resolve(root), file)
