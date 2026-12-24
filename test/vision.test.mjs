/**
 * pdsh_vision：纯函数（visionPlan / cropBox / visionTokens）+ 真驱动（vision.py）。
 *
 * 纯函数无环境依赖，直接测。真驱动需要 PIL + tesseract（本机有，CI 可能没有）：
 * 探测不到就 skip，不把环境缺失当测试失败。crop/diff/ocr 不需要桌面（KWin），
 * 只要 Python 库在就能跑，比 linux-desktop 的测试覆盖更实。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { cropBox, runVisionOp, visionCamera, visionPlan, visionTokens, VISION_DRIVER } from '../host/vision.js'
import { applyEvent, emptyLedger } from '../host/computer.js'

test('visionPlan: 阶梯从文本到像素，budget 是数字上限', () => {
  const plan = visionPlan({ budget: 8 })
  assert.equal(plan.estimated, true)
  assert.equal(plan.budget, 8)
  assert.ok(plan.perShot > 0, '1920×1080 默认屏的单张成本要估出来')
  const steps = plan.ladder.map((s) => s.step)
  assert.deepEqual(steps, ['text', 'diff', 'ocr', 'crop', 'read'], '顺序钉死：文本 → diff → ocr → 裁剪 → 才 read_image')
})

test('visionPlan: hasOcr=false 时去掉 ocr 步', () => {
  const steps = visionPlan({ hasOcr: false }).ladder.map((s) => s.step)
  assert.ok(!steps.includes('ocr'))
  assert.deepEqual(steps, ['text', 'diff', 'crop', 'read'])
})

test('visionPlan: 非法 budget 退回默认 10，不 NaN', () => {
  assert.equal(visionPlan({ budget: NaN }).budget, 10)
  assert.equal(visionPlan({ budget: -3 }).budget, 10)
  assert.equal(visionPlan({}).budget, 10)
})

test('visionTokens: 与 computer 同口径（1920×1080 ≈ 2765）', () => {
  assert.equal(visionTokens({ width: 1920, height: 1080 }), Math.ceil((1920 * 1080) / 750))
  assert.equal(visionTokens({}), Math.ceil((1920 * 1080) / 750), '缺省 = 默认屏')
})

test('cropBox: 正常裁剪 + 降采样按面积计费', () => {
  const full = cropBox({ width: 1920, height: 1080, x: 100, y: 100, w: 400, h: 300, maxEdge: 0 })
  assert.deepEqual({ x: full.x, y: full.y, width: full.width, height: full.height }, { x: 100, y: 100, width: 400, height: 300 })
  assert.equal(full.ratio, 1)
  assert.equal(full.tokens, Math.ceil((400 * 300) / 750))

  const small = cropBox({ width: 1920, height: 1080, x: 100, y: 100, w: 400, h: 300, maxEdge: 150 })
  assert.equal(small.width, 150, '长边压到 150')
  assert.equal(small.height, 113, '等比：300 * 150/400 = 112.5 → 113')
  assert.ok(small.ratio < 1)
  assert.equal(small.tokens, Math.ceil((150 * 113) / 750), 'token 按裁剪后的面积算')
})

test('cropBox: 区域越界被夹回图像边界', () => {
  const b = cropBox({ width: 100, height: 100, x: 90, y: 90, w: 500, h: 500 })
  assert.equal(b.x, 90)
  assert.equal(b.y, 90)
  assert.equal(b.width, 10, '宽被夹到图像右边界')
  assert.equal(b.height, 10)
})

test('cropBox: 参数缺失/非法 → null，调用方跳过而不是炸', () => {
  assert.equal(cropBox({}), null)
  assert.equal(cropBox({ width: 100, height: 100, x: 0, y: 0, w: -5, h: 10 }), null)
  assert.equal(cropBox({ width: '100', height: 100, x: 0, y: 0, w: 10, h: 10 }), null)
  assert.equal(cropBox(null), null)
})

// ---------------------------------------------------------------------------
// 真驱动（vision.py）：需要 PIL + tesseract，没有就 skip。
// crop/diff/ocr 不需要桌面，比 linux-desktop 的假驱动测试更实。
// ---------------------------------------------------------------------------

let driverReady = null
async function driverAvailable() {
  if (driverReady !== null) return driverReady
  try {
    const probe = await runVisionOp({ op: 'noop' }, { timeoutMs: 15_000 })
    // noop 会返回 unknown op 的 ok:false —— 能到这一步说明 python + PIL 都活着
    driverReady = probe.error ? !/no python|spawn .* failed|ENOENT/.test(probe.error) : true
  } catch {
    driverReady = false
  }
  if (driverReady) {
    // 再探 tesseract：ocr 用例依赖它
    const { runCommand } = await import('../host/exec.js')
    const t = await runCommand('tesseract', ['--version'], { timeoutMs: 10_000 })
    driverReady = t.code === 0
  }
  return driverReady
}

async function makePng(dir, name, { width = 200, height = 100, color = [255, 255, 255], paint = null } = {}) {
  const file = path.join(dir, name)
  const py = `
import sys, json
from PIL import Image, ImageDraw
spec = json.loads(sys.argv[1])
im = Image.new("RGB", (spec["width"], spec["height"]), tuple(spec["color"]))
d = ImageDraw.Draw(im)
if spec.get("paint") == "text":
    d.rectangle([10, 10, 190, 90], fill=(0, 0, 0))
    d.text((20, 40), "PDSH VISION 42", fill=(255, 255, 255))
im.save(sys.argv[2], "PNG")
`
  const { runCommand } = await import('../host/exec.js')
  const r = await runCommand('python3', ['-B', '-c', py, JSON.stringify({ width, height, color, paint }), file], { timeoutMs: 20_000 })
  if (r.code !== 0) throw new Error(`makePng failed: ${(r.stderr || '').slice(0, 200)}`)
  return file
}

test('vision.py crop: 裁剪 + 降采样落盘，尺寸对得上', async (t) => {
  if (!(await driverAvailable())) return t.skip('PIL/tesseract 不可用')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-vision-test-'))
  const src = await makePng(dir, 'src.png', { width: 200, height: 100 })
  const out = path.join(dir, 'crop.png')
  const r = await runVisionOp({ op: 'crop', src, out, x: 10, y: 10, w: 100, h: 50 })
  assert.equal(r.ok, true, r.error || '')
  assert.equal(r.width, 100)
  assert.equal(r.height, 50)
  const stat = await fs.stat(out)
  assert.ok(stat.size > 0, '裁剪结果真的落盘了')
})

test('vision.py diff: 相同图 changed=false，不同图给出占比与外接框', async (t) => {
  if (!(await driverAvailable())) return t.skip('PIL/tesseract 不可用')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-vision-test-'))
  const a = await makePng(dir, 'a.png')
  const b = await makePng(dir, 'b.png')
  const same = await runVisionOp({ op: 'diff', a, b })
  assert.equal(same.ok, true)
  assert.equal(same.changed, false, '两张一样的图 diff = 没变化')
  assert.equal(same.ratio, 0)

  const c = await makePng(dir, 'c.png', { paint: 'text' })
  const diff = await runVisionOp({ op: 'diff', a, b: c })
  assert.equal(diff.ok, true)
  assert.equal(diff.changed, true)
  assert.ok(diff.ratio > 0.01, `变化占比要显著（实得 ${diff.ratio}）`)
  assert.ok(diff.bbox, '变化区域要有外接框')
  assert.ok(diff.bbox.width > 0 && diff.bbox.height > 0)
})

test('vision.py diff: 尺寸不一致给 ok:false 而不是炸', async (t) => {
  if (!(await driverAvailable())) return t.skip('PIL/tesseract 不可用')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-vision-test-'))
  const a = await makePng(dir, 'a.png', { width: 200, height: 100 })
  const b = await makePng(dir, 'b.png', { width: 100, height: 50 })
  const r = await runVisionOp({ op: 'diff', a, b })
  assert.equal(r.ok, false)
  assert.match(r.error, /size mismatch/)
})

test('vision.py ocr: 能读出画上去的文字', async (t) => {
  if (!(await driverAvailable())) return t.skip('PIL/tesseract 不可用')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-vision-test-'))
  const src = await makePng(dir, 'text.png', { paint: 'text' })
  const r = await runVisionOp({ op: 'ocr', src })
  assert.equal(r.ok, true, r.error || '')
  assert.ok(r.chars > 0, 'OCR 出了字符')
  assert.match(r.text, /VISION/, '读出画上去的关键词')
})

test('vision.py: 未知 op / 坏 JSON 都是 ok:false 而不是抛', async (t) => {
  if (!(await driverAvailable())) return t.skip('PIL/tesseract 不可用')
  const bad = await runVisionOp({ op: 'nope' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /unknown op/)
  // 直接跑坏 JSON 分支
  const { runCommand } = await import('../host/exec.js')
  const r = await runCommand('python3', ['-B', VISION_DRIVER, '{broken'], { timeoutMs: 10_000 })
  assert.equal(r.code, 0)
  assert.match(r.stdout, /bad request json/)
})

// ---------------------------------------------------------------------------
// 摄像头（action=camera）：不依赖桌面，但依赖 ffmpeg + /dev/video*。
// ---------------------------------------------------------------------------

test('vision.py camera: maxEdge 非法与设备不存在都是 ok:false', async () => {
  const bad = await runVisionOp({ op: 'camera', out: '/tmp/pdsh-cam-bad.png', maxEdge: 0 })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /maxEdge/)

  const old = process.env.PDSH_CAMERA_DEVICE
  process.env.PDSH_CAMERA_DEVICE = '/dev/video-does-not-exist'
  try {
    const missing = await runVisionOp({ op: 'camera', out: '/tmp/pdsh-cam-bad.png' })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /摄像头设备不存在/)
  } finally {
    if (old === undefined) delete process.env.PDSH_CAMERA_DEVICE
    else process.env.PDSH_CAMERA_DEVICE = old
  }
})

test('visionCamera: 真机抓帧落盘 + 尺寸/token 估算，并计入视觉台账', async (t) => {
  const { runCommand } = await import('../host/exec.js')
  const ffmpeg = await runCommand('ffmpeg', ['-version'], { timeoutMs: 5_000 })
  const devices = await fs.readdir('/dev').catch(() => [])
  const hasCamera = ffmpeg.code === 0 && devices.some((d) => /^video[0-9]+$/.test(d))
  if (!hasCamera) return t.skip('无 ffmpeg 或 /dev/video*')

  const r = await visionCamera({ maxEdge: 320 })
  if (!r.ok && /占用|超时|未找到摄像头设备/.test(r.error || '')) return t.skip(`摄像头不可用：${r.error}`)
  assert.equal(r.ok, true, r.error || '')
  assert.equal(r.action, 'camera')
  assert.match(r.path, /camera-.*\.png$/)
  assert.ok(r.width > 0 && r.height > 0)
  assert.ok(Math.max(r.width, r.height) <= 320, '按 maxEdge 降采样')
  assert.equal(r.tokens, Math.ceil((r.width * r.height) / 750))
  assert.equal(r.estimated, true)
  const stat = await fs.stat(r.path)
  assert.ok(stat.size > 0, '抓帧真的落盘了')
  await fs.unlink(r.path).catch(() => {})

  const ledger = applyEvent(emptyLedger({ budget: 10 }), {
    kind: 'vision-camera',
    screen: { width: r.width, height: r.height },
    tokens: r.tokens,
  })
  assert.equal(ledger.run.shots, 1, '摄像头抓帧计入截图张数')
  assert.equal(ledger.run.tokens, r.tokens, '按像素计入 token')
})
