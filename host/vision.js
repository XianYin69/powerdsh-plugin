/**
 * pdsh_vision —— 纯视觉层：只管「看」，不驱动桌面、不替代 pdsh_desktop 的动作。
 *
 * 与 pdsh_desktop（动）/ pdsh_computer（预算）解耦，是「视觉从 computer use 中
 * 分离」的落地。铁律：**图片不进上下文**——模型拿到的是路径 + token 估算 +
 * 本地预处理后的最小信息（OCR 文字 / 变化区域 / 裁剪后路径），要真看图才
 * read_image。默认不看。
 *
 * 像素计价与 host/computer.js 同一口径（tokens ≈ 像素 / 750），视觉成本单独
 * 记账（kind: vision-*），与 pdsh_desktop 的截图同一本 .pdsh/computer.json。
 */
import { fileURLToPath } from 'node:url'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { runCommand } from './exec.js'
import { screenshotTokens } from './computer.js'
import { linuxScreenshot } from './linux-desktop.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export const VISION_DRIVER = path.join(here, 'vision.py')

/** 视觉截图的落盘目录（tmpdir，与 pdsh_desktop 的截图分开，归属清晰；由 linux-desktop 的 prune 统一清理）。 */
export const VISION_DIR = path.join(os.tmpdir(), 'pdsh-vision-shots')
export const VISION_TIMEOUT = 20_000

/**
 * 视觉驱动的 python 解释器（纯函数，platform 可注入）：win32 用 `py` 启动器——
 * `python.exe` 在 Windows 上可能是 Microsoft Store 的占位假 python；其余平台用 `python3`。
 */
export function pythonFor(platform = process.platform) {
  return platform === 'win32' ? 'py' : 'python3'
}

/** 与 computer 同一口径的像素计价。 */
export function visionTokens({ width, height } = {}) {
  return screenshotTokens({ width, height })
}

/**
 * 视觉便宜阶梯（纯函数）：从「不花钱的文本」到「花钱的像素」。
 * 与 pdsh_computer 的 cheapLadder 同构，但强调「默认不看图」。
 */
export function visionPlan({ screen, budget = 10, hasOcr = true } = {}) {
  const perShot = screenshotTokens(screen)
  const bn = Math.floor(Number(budget))
  const cap = Number.isFinite(bn) && bn > 0 ? bn : 10
  const steps = [
    { step: 'text', text: '先读 a11y 控件树 / 窗口标题（零图像成本）', imageTokens: 0, why: '能用文本定位就不付像素钱' },
    { step: 'diff', text: '与上一张截图比变化，只看变化区域', imageTokens: 0, why: 'diff 结论是文字，不是图' },
  ]
  if (hasOcr) {
    steps.push({ step: 'ocr', text: '对目标区域 OCR 出文字', imageTokens: 0, why: '文字进上下文比画面便宜一个量级' })
  }
  steps.push(
    { step: 'crop', text: '只截/只裁目标窗口，不截全屏', imageTokens: 0, why: '裁剪后按面积计费' },
    { step: 'read', text: '只有明确需要才 read_image 看图', imageTokens: 0, why: '默认不看，这是铁律' },
  )
  return { estimated: true, budget: cap, perShot, ladder: steps }
}

/**
 * 裁剪框计算（纯函数）：把「目标区域 + 长边上限」换算成实际裁切尺寸与 token。
 * 参数缺失或非法返回 null——调用方据此决定是否跳过裁剪。
 */
export function cropBox(input) {
  const { width, height, x, y, w, h, maxEdge = 0 } = input || {}
  const nums = [width, height, x, y, w, h]
  if (!nums.every((n) => Number.isFinite(n) && n > 0)) return null
  const W = Math.floor(width)
  const H = Math.floor(height)
  const bx = Math.max(0, Math.min(Math.floor(x), W - 1))
  const by = Math.max(0, Math.min(Math.floor(y), H - 1))
  const bw = Math.max(1, Math.min(Math.floor(w), W - bx))
  const bh = Math.max(1, Math.min(Math.floor(h), H - by))
  let tw = bw
  let th = bh
  if (Number(maxEdge) > 0) {
    const r = Math.min(1, Number(maxEdge) / Math.max(bw, bh))
    if (r < 1) {
      tw = Math.max(1, Math.round(bw * r))
      th = Math.max(1, Math.round(bh * r))
    }
  }
  return { x: bx, y: by, width: tw, height: th, ratio: Number((tw / bw).toFixed(4)), tokens: visionTokens({ width: tw, height: th }) }
}

/**
 * OCR 缺 tesseract 时，驱动只会把 Python 的 FileNotFoundError 原样抛回来；
 * 这里换成可执行的中文提示（.py 不动，包装在 JS 层）。
 */
export function normalizeVisionError(request, parsed) {
  if (!parsed || parsed.ok !== false) return parsed
  const error = String(parsed.error ?? '')
  if (request?.op === 'ocr' && /FileNotFoundError/i.test(error) && /tesseract/i.test(error)) {
    return { ...parsed, error: 'tesseract 未安装，请安装后重试', missingTesseract: true }
  }
  if (request?.op === 'camera' && /ffmpeg 未安装/.test(error)) {
    return { ...parsed, missingFfmpeg: true }
  }
  return parsed
}

/**
 * 跑一次 vision 驱动（一次性：请求进 argv[1]，结果取 stdout 第一行 JSON）。
 * 用 runCommand 复用超时/清理/退化语义，不自己写 spawn 循环。
 * python 可显式注入；否则按平台选（win32 → py，其余 → python3）。
 */
export async function runVisionOp(request, { timeoutMs = VISION_TIMEOUT, python, platform = process.platform } = {}) {
  const res = await runCommand(python ?? pythonFor(platform), ['-B', VISION_DRIVER, JSON.stringify(request)], { timeoutMs })
  if (res.error) return { ok: false, error: res.error }
  if (res.code !== 0) return { ok: false, error: `vision driver exit ${res.code}: ${(res.stderr || '').slice(0, 200)}` }
  const line = String(res.stdout || '').split('\n').map((l) => l.trim()).find(Boolean)
  if (!line) return { ok: false, error: `vision driver produced no output${res.stderr ? ': ' + String(res.stderr).slice(0, 200) : ''}` }
  try {
    const parsed = JSON.parse(line)
    if (!parsed.ok && res.stderr && !parsed.error) parsed.error = String(res.stderr).slice(0, 300)
    return normalizeVisionError(request, parsed)
  } catch {
    return { ok: false, error: `vision driver returned non-JSON: ${line.slice(0, 200)}` }
  }
}

/**
 * 截图（视觉层）：复用 pdsh_desktop 的 linuxScreenshot，但落盘到 VISION_DIR，
 * 返回路径 + 尺寸 + token 估算。**不返回图片内容**。
 */
/** 默认摄像头抓帧长边上限（与 vision.py 的 CAMERA_MAX_EDGE 一致）。 */
export const CAMERA_DEFAULT_MAX_EDGE = 1280

/**
 * 摄像头抓帧（视觉层）：走 vision.py 的 camera op，落盘到 VISION_DIR，
 * 返回路径 + 尺寸 + token 估算。**不返回图片内容**，沿用视觉层铁律。
 */
export async function visionCamera({ maxEdge = CAMERA_DEFAULT_MAX_EDGE, timeout, dir = VISION_DIR } = {}) {
  const edge = Number(maxEdge)
  if (!Number.isFinite(edge) || edge <= 0) return { ok: false, error: 'maxEdge 必须是正数' }
  await fs.mkdir(dir, { recursive: true })
  const out = path.join(dir, `camera-${Date.now()}-${Math.floor(Math.random() * 1000)}.png`)
  const request = { op: 'camera', out, maxEdge: edge }
  if (timeout !== undefined) request.timeout = timeout
  const result = await runVisionOp(request, { timeoutMs: 30_000 })
  if (!result.ok) return result
  return {
    ok: true,
    action: 'camera',
    path: result.out,
    device: result.device,
    width: result.width,
    height: result.height,
    maxEdge: result.maxEdge,
    tokens: visionTokens({ width: result.width, height: result.height }),
    estimated: true,
  }
}

export async function visionShot({ mode = 'full', maxEdge = 0, dir = VISION_DIR } = {}) {
  const shot = await linuxScreenshot({ mode, maxEdge, dir })
  if (!shot.ok) return shot
  return {
    ok: true,
    path: shot.path,
    width: shot.width,
    height: shot.height,
    logicalWidth: shot.logicalWidth,
    logicalHeight: shot.logicalHeight,
    ratio: shot.ratio,
    scale: shot.scale,
    tokens: visionTokens({ width: shot.width, height: shot.height }),
    estimated: true,
  }
}
