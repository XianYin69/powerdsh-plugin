/**
 * computer use（桌面自动化）的省 token 集成（全部离线）。
 *
 * 桌面任务最贵的动作不是点击，是「截图进上下文」：一张 1920×1080 的画面按像素
 * 折算约 2.8k tokens，走一步截一张的循环几十张就能吃掉一个长会话的预算。
 * 这里不重造桌面驱动（那是 dsh-codex-style-computer-use 的活），只补三件它不做的事：
 *
 *   1. 便宜阶梯（纯函数）：能读文本（UIA/控件树/OCR）就不截屏；必须截图时只截目标窗口。
 *   2. 预算台账（.pdsh/computer.json）：按任务记截图张数与估算 token，超预算先问人。
 *   3. 注入提示：装了桌面插件才注入一段短规则，最近有桌面活动才展开成完整段——
 *      没有桌面任务时不花 token，有任务时把「先文本后像素」钉在系统提示里。
 *
 * 计价口径是**估算**：像素/750 是通用视觉后端的量级，不同 provider 有差异，
 * 所以返回里一律标 estimated，不当精确账单用。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { dshHome, nowIso, readJson, writeJson } from './core.js'

export const COMPUTER_PLUGIN = 'dsh-codex-style-computer-use'
export const COMPUTER_REPO = 'https://github.com/ltmroberthk915/dsh-computer-use'
export const LEDGER_FILE = 'computer.json'
export const LEDGER_VERSION = 1
export const DEFAULT_SCREEN = { width: 1920, height: 1080 }
/** 视觉后端常见的像素→token 折算：tokens ≈ 像素 / 750。 */
export const SCREENSHOT_TOKEN_DIVISOR = 750
/** 一段桌面任务默认允许的截图张数。 */
export const DEFAULT_DESKTOP_BUDGET = 40
/** 最近多久内有桌面活动，才算「这段会话正在做桌面任务」。 */
export const DESKTOP_RECENT_MS = 45 * 60 * 1000
export const MAX_HISTORY = 10

/** 计划里给出的硬规则：和注入的提示同一套口径，避免两处说法不一致。 */
export const DESKTOP_RULES = [
  '操作优先级：脚本 > 静默 > 抢占，抢占必须请示。能 invoke/脚本/a11y/CDP 文本做的，不点坐标、不切前台。',
  '脚本=pdsh_desktop {action:"invoke"}（AT-SPI 动作，confirm:true，不占用户鼠标键盘）；静默=pdsh_vision 截图/OCR（不碰前台）。',
  '抢占=click/key/type/scroll/drag/pointer/activate/close/minimize 或含坐标步的 steps：会接管鼠标键盘/切前台，无法后台化，除 confirm:true 还要 userApproved:true——必须先问过用户拿到同意才带，未带会被拒（needsUserApproval）。',
  '平台边界：pdsh_desktop/pdsh_vision 的桌面驱动只支持 Linux；Windows 上这些工具 early-return unsupported，改用 pdsh_run（pwsh/CLI）、CDP 文本与文件系统工具，不要试图在 Windows 上找桌面驱动。',
  '先读文本后截图：UIA/控件树/OCR/DOM 能读到的，不截屏；截图只用于定位或验证。',
  '一张截图按面积计费：只截目标窗口，不截全屏、不截多屏。',
  '同一画面不重截；状态真的变了才补一张。',
  '先一次规划到目标，再连续执行，别走一步截一张。',
  '截图不进下一轮上下文：把看到的结论写成一句文字（窗口/控件/结果）。',
  '整段桌面循环交给子智能体，主线只收文字结论。',
  '发送/支付/删除/登录这类不可逆动作前，用 computer_ask 停下等人。',
  '超过预算（默认 40 张）先问用户，不要自己续。',
]

function positive(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function count(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

export function screenOf(screen = {}) {
  return {
    width: positive(screen?.width) ?? DEFAULT_SCREEN.width,
    height: positive(screen?.height) ?? DEFAULT_SCREEN.height,
  }
}

/** 一张截图的估算 token（标 estimated：不同 provider 的折算不一样）。 */
export function screenshotTokens(screen = {}) {
  const { width, height } = screenOf(screen)
  return Math.ceil((width * height) / SCREENSHOT_TOKEN_DIVISOR)
}

/**
 * 便宜阶梯：从「不花钱的文本」到「花钱的像素」。
 * 返回的步骤顺序就是建议执行顺序；imageTokens 为 0 的步骤不产生图片成本。
 */
export function cheapLadder({ hasUia = true, hasOcr = true, screen = DEFAULT_SCREEN } = {}) {
  const shot = screenshotTokens(screen)
  const steps = []
  // 脚本优先（Skydive 的本质是砍往返）：AT-SPI 动作发给应用、不占物理输入，
  // 一次规划后整段脚本跑完，中间零截图零往返。这是数量级的省，排第一。
  steps.push({
    step: 'script',
    text: '优先脚本：pdsh_desktop {action:"invoke"}（AT-SPI 动作）/ 一次规划后的动作序列 / CLI',
    imageTokens: 0,
    textTokens: 200,
    why: '动作发给应用，不占用户的鼠标键盘；一次往返做完一串',
  })
  if (hasUia) {
    steps.push({
      step: 'uia',
      text: '读控件树/可访问性文本（UIA、DOM、AX）定位目标',
      imageTokens: 0,
      textTokens: 300,
      why: '能用文本定位就不付像素钱',
    })
  }
  if (hasOcr) {
    steps.push({
      step: 'ocr',
      text: '对目标窗口做一次 OCR，只要文字（截图留在本地）',
      imageTokens: 0,
      textTokens: 400,
      why: '文字进上下文比画面便宜一个量级',
    })
  }
  steps.push({
    step: 'plan',
    text: '一次规划到目标：写清从当前状态到结果的点击/输入序列',
    imageTokens: 0,
    textTokens: 200,
    why: '走一步截一张是最大的浪费',
  })
  steps.push({
    step: 'shot',
    text: '只截目标窗口，单张',
    imageTokens: shot,
    textTokens: 0,
    why: '像素按面积计费',
  })
  steps.push({
    step: 'act',
    text: '按计划连续执行，中间不截',
    imageTokens: 0,
    textTokens: 0,
    why: '动作本身不花 token',
  })
  steps.push({
    step: 'verify',
    text: '用文本回读（UIA/OCR/窗口标题）验证结果，不补第二张截图',
    imageTokens: 0,
    textTokens: 300,
    why: '验证用文字，结论写一句就够',
  })
  return steps
}

/** 给一段桌面任务立预算：阶梯 + 单张成本 + 最坏/计划两档估算。 */
export function desktopPlan({ goal = '', budget = DEFAULT_DESKTOP_BUDGET, screen = DEFAULT_SCREEN, hasUia = true, hasOcr = true } = {}) {
  const ladder = cheapLadder({ hasUia, hasOcr, screen })
  const perShot = screenshotTokens(screen)
  const cap = Math.max(1, count(budget, DEFAULT_DESKTOP_BUDGET))
  const plannedShots = Math.min(3, cap)
  return {
    estimated: true,
    goal: String(goal ?? '').trim(),
    budget: cap,
    screen: screenOf(screen),
    perShot,
    ladder,
    plannedShots,
    plannedTokens: perShot * plannedShots + 900,
    worstTokens: perShot * cap,
    rules: DESKTOP_RULES,
  }
}

export function computerPath(root) {
  return path.join(root, '.pdsh', LEDGER_FILE)
}

export function emptyLedger({ budget = DEFAULT_DESKTOP_BUDGET } = {}) {
  return {
    version: LEDGER_VERSION,
    budget: Math.max(1, count(budget, DEFAULT_DESKTOP_BUDGET)),
    run: null,
    history: [],
    updatedAt: '',
  }
}

function normalizeRun(raw, now) {
  if (!raw || typeof raw !== 'object') return null
  const shots = count(raw.shots, 0)
  return {
    id: String(raw.id ?? 'desk-' + now),
    goal: String(raw.goal ?? '').trim() || '桌面任务',
    status: raw.status === 'done' || raw.status === 'aborted' ? raw.status : 'open',
    startedAt: String(raw.startedAt ?? ''),
    updatedAt: String(raw.updatedAt ?? raw.startedAt ?? ''),
    shots,
    tokens: count(raw.tokens, 0),
    kinds: raw.kinds && typeof raw.kinds === 'object' ? { ...raw.kinds } : {},
  }
}

/** 读坏的台账一律退回空台账：宁可从零算，也不要让一次坏 JSON 卡住工具。 */
export function normalizeLedger(raw, { budget } = {}) {
  if (!raw || typeof raw !== 'object') return emptyLedger({ budget })
  const base = emptyLedger({ budget: raw.budget ?? budget })
  return {
    version: LEDGER_VERSION,
    budget: Math.max(1, count(raw.budget ?? budget, base.budget)),
    run: normalizeRun(raw.run, Date.now()),
    history: Array.isArray(raw.history)
      ? raw.history.filter((entry) => entry && typeof entry === 'object').slice(0, MAX_HISTORY)
      : [],
    updatedAt: String(raw.updatedAt ?? ''),
  }
}

function closeRun(run, now) {
  return {
    id: run.id,
    goal: run.goal,
    status: run.status === 'aborted' ? 'aborted' : 'done',
    shots: count(run.shots, 0),
    tokens: count(run.tokens, 0),
    startedAt: run.startedAt,
    closedAt: new Date(now).toISOString(),
  }
}

/**
 * 记一次桌面事件（纯函数）：plan 开一段运行，screenshot 记张数与 token，
 * done/abort 收尾进 history，reset 清空。没有运行时的 note 会隐式开一段，
 * 这样「忘了先 plan」也不会把截图漏出预算之外。
 */
export function applyEvent(ledger, event = {}, now = Date.now()) {
  const base = ledger && typeof ledger === 'object' ? ledger : emptyLedger()
  const kind = String(event.kind ?? 'action')
  if (kind === 'reset') return emptyLedger({ budget: event.budget ?? base.budget })

  const next = {
    ...base,
    run: base.run ? normalizeRun(base.run, now) : null,
    history: Array.isArray(base.history) ? base.history.slice(0, MAX_HISTORY) : [],
    updatedAt: new Date(now).toISOString(),
  }
  const stamp = new Date(now).toISOString()

  if (kind === 'plan' || kind === 'start') {
    if (next.run) next.history.unshift(closeRun({ ...next.run, status: 'done' }, now))
    next.run = {
      id: String(event.id ?? 'desk-' + now),
      goal: String(event.goal ?? '').trim() || '桌面任务',
      status: 'open',
      startedAt: stamp,
      updatedAt: stamp,
      shots: 0,
      tokens: 0,
      kinds: { plan: 1 },
    }
    if (event.budget) next.budget = Math.max(1, count(event.budget, next.budget))
    next.history = next.history.slice(0, MAX_HISTORY)
    return next
  }

  if (!next.run) {
    next.run = {
      id: 'desk-' + now,
      goal: String(event.goal ?? '').trim() || '桌面任务',
      status: 'open',
      startedAt: stamp,
      updatedAt: stamp,
      shots: 0,
      tokens: 0,
      kinds: {},
    }
  }
  const run = next.run
  run.updatedAt = stamp
  run.kinds = { ...(run.kinds ?? {}), [kind]: count(run.kinds?.[kind], 0) + 1 }
  // 截图类事件计张数与 token：pdsh_desktop 的 screenshot 与 pdsh_vision 的
  // vision-shot / vision-camera 都进同一本台账（视觉成本单独记账，但同一口径）。
  if (kind === 'screenshot' || kind === 'vision-shot' || kind === 'vision-camera') {
    run.shots += Math.max(1, count(event.screenshots, 1))
    run.tokens += count(event.tokens, 0) || screenshotTokens(event.screen)
  }
  if (kind === 'done' || kind === 'abort') {
    next.history.unshift(closeRun({ ...run, status: kind === 'abort' ? 'aborted' : 'done' }, now))
    next.run = null
    next.history = next.history.slice(0, MAX_HISTORY)
  }
  return next
}

function lastTouchedAt(ledger) {
  if (ledger?.run?.updatedAt) return Date.parse(ledger.run.updatedAt)
  const closed = ledger?.history?.[0]?.closedAt
  return closed ? Date.parse(closed) : NaN
}

export function desktopRecent(ledger, now = Date.now(), windowMs = DESKTOP_RECENT_MS) {
  const at = lastTouchedAt(ledger)
  if (!Number.isFinite(at)) return false
  const age = Number(now) - at
  return age >= 0 && age <= Math.max(0, Number(windowMs) || 0)
}

export async function readDesktop(root, { budget } = {}) {
  if (!root) return emptyLedger({ budget })
  return normalizeLedger(await readJson(computerPath(root), null).catch(() => null), { budget })
}

export async function writeDesktop(root, ledger) {
  await fs.mkdir(path.join(root, '.pdsh'), { recursive: true })
  await writeJson(computerPath(root), ledger)
  return ledger
}

export function desktopSummary(ledger, { now = Date.now(), windowMs = DESKTOP_RECENT_MS } = {}) {
  const base = normalizeLedger(ledger)
  const run = base.run
  const used = run ? count(run.shots, 0) : 0
  const budget = Math.max(1, count(base.budget, DEFAULT_DESKTOP_BUDGET))
  const kinds = run?.kinds && typeof run.kinds === 'object' ? { ...run.kinds } : {}
  // 文本读取不花图像钱：uia/ocr（pdsh_desktop a11y）与 vision-ocr（pdsh_vision）都算。
  const textOps = count(kinds.uia, 0) + count(kinds.ocr, 0) + count(kinds['vision-ocr'], 0)
  return {
    estimated: true,
    recent: desktopRecent(base, now, windowMs),
    budget,
    used,
    remaining: Math.max(0, budget - used),
    tokens: run ? count(run.tokens, 0) : 0,
    perShot: screenshotTokens(),
    // 钱花在哪：读文本（uia/ocr）不花钱，截图按张/按像素花钱。
    kinds,
    textOps,
    /** 一行拆解，面板直接显示「文 2 · 图 1」。 */
    kindsText: used || textOps ? `文 ${textOps} · 图 ${used}` : '',
    run: run
      ? { id: run.id, goal: run.goal, status: run.status, shots: used, tokens: count(run.tokens, 0), startedAt: run.startedAt }
      : null,
    history: (base.history ?? []).slice(0, 3),
    updatedAt: base.updatedAt,
  }
}

/** 最近有桌面活动时的完整提示段（约 250 tokens）。 */
export function computerPromptSection(ledger, { now = Date.now(), windowMs = DESKTOP_RECENT_MS } = {}) {
  if (!desktopRecent(ledger, now, windowMs)) return ''
  const summary = desktopSummary(ledger, { now, windowMs })
  const screen = screenOf()
  return [
    '桌面任务省 token（PowerDSH 正在记账）：',
    '- 优先级 脚本 > 静默 > 抢占（抢占必须先请示）：invoke/脚本不占鼠标键盘；截图/OCR 静默；click/key/activate 等抢占要问过用户再带 userApproved:true。',
    '- 桌面返回带三态 status：done=做完；blocked=被拦（换路径，别原地重试）；needDecision=必须停下问人。',
    '- 等应用/等状态用 pdsh_desktop {action:"wait", app|title, timeoutMs}：一次等待代替 N 次轮询截图；超时不要再等同一条件。',
    '- 先读文本后截图：UIA/控件树/OCR 能读到的，不截屏；截图只用于定位或验证。',
    '- 一张 ' + screen.width + '×' + screen.height + ' 截图 ≈ ' + summary.perShot + ' tokens；同一画面不重截，状态变了才截。',
    '- 先一次规划到目标，再连续执行；别走一步截一张。',
    '- 结论写成文字（窗口/控件/结果），截图不进下一轮上下文；整段桌面循环交给子智能体，主线只收文字结论。',
    '- 发送/支付/删除/登录这类不可逆动作前，用 computer_ask 停下等人。',
    '- 本次桌面运行：截图 ' + summary.used + '/' + summary.budget + '，约 ' + summary.tokens + ' tokens；超预算先问用户。',
  ].join('\n')
}

/** 装了桌面插件、但这段会话还没开桌面任务时的短提示（约 100 tokens）。 */
export function computerCapabilitySection(plugin, ledger, { now = Date.now(), linux = null } = {}) {
  if (!plugin?.installed && !linux) return ''
  if (desktopRecent(ledger, now)) return computerPromptSection(ledger, { now })
  const lines = []
  if (linux) {
    lines.push(
      '这台机器是 Linux 桌面，PowerDSH 自带驱动：pdsh_desktop（动）+ pdsh_vision（看）+ pdsh_computer（预算）。',
      '- 优先级 脚本 > 静默 > 抢占，抢占必须请示：invoke（脚本，confirm:true）不占鼠标键盘；截图/OCR（静默）不碰前台；click/key/type/activate 等抢占型除 confirm:true 还要先问用户、带 userApproved:true（未带返回 needsUserApproval）。',
      '- 先读文本（pdsh_desktop a11y 控件树 / pdsh_vision ocr）再截图；发送/支付/删除/登录等不可逆动作前先问人。',
      '- 截图走 pdsh_vision {action:"shot"}（带 id/title/className 定向截图会先做桌面预检）；图片不进上下文，只有明确需要才 read_image。',
      '- 坐标是 KWin 逻辑像素：shot 默认逻辑 1:1，图上 (x,y) 即点击坐标。',
    )
  }
  if (plugin?.installed) {
    lines.push(
      '这台机器装了桌面自动化（' + COMPUTER_PLUGIN + '，' + COMPUTER_REPO + '）。',
      '- 截图按像素计费（' + DEFAULT_SCREEN.width + '×' + DEFAULT_SCREEN.height + ' ≈ ' + screenshotTokens() + ' tokens/张）：先读 UIA/OCR 文本，再决定要不要截图；同一画面不重截。',
      '- 要开一段桌面任务，先用 pdsh_computer {action:"plan", goal:"…"} 立预算；发送/支付/删除等不可逆动作前用 computer_ask 停下等人。',
    )
  }
  return lines.join('\n')
}

/** 这段建议直接写进工具返回，让 agent 读完就知道下一步。 */
export function desktopAdvice(summary, plugin, { linux = null } = {}) {
  if (!plugin?.installed && !linux) {
    return '没装 ' + COMPUTER_PLUGIN + '：先用 dsh plugin add 装上（仓库 ' + COMPUTER_REPO + '）；Linux 上可以直接用自带的 pdsh_desktop。'
  }
  if (summary.remaining <= 0) {
    return '截图预算用完了（' + summary.used + '/' + summary.budget + '）：先问用户要不要继续，一张 ≈ ' + summary.perShot + ' tokens。'
  }
  if (summary.used * 2 >= summary.budget) {
    return '预算过半（' + summary.used + '/' + summary.budget + '）：剩下只用文本回读验证，不要补截图。'
  }
  if (summary.textOps || summary.used) {
    return '已花：文 ' + (summary.textOps || 0) + ' 次 / 图 ' + summary.used + ' 张（≈ ' + summary.tokens + ' tok）；能读文本就别补截图。'
  }
  if (linux) {
    return 'Linux 桌面：先 pdsh_desktop {action:"windows"} / a11y 定位，再带 confirm 写操作；截图走 pdsh_vision {action:"shot"}。'
  }
  return '先读文本再截图；整段循环交给子智能体，主线只收结论。'
}

let pluginCache = { at: 0, home: '', value: null }

/** 探测 profile 里有没有装桌面插件（30 秒缓存，纯文件读，不联网）。 */
export async function detectComputerPlugin({ home = null, fresh = false } = {}) {
  const base = home ?? dshHome()
  const now = Date.now()
  if (!fresh && pluginCache.value && pluginCache.home === base && now - pluginCache.at < 30000) return pluginCache.value
  const value = { installed: false, version: null, profile: null, plugin: COMPUTER_PLUGIN, repo: COMPUTER_REPO }
  try {
    const profilesDir = path.join(base, 'profiles')
    const names = await fs.readdir(profilesDir).catch(() => [])
    for (const name of names.sort()) {
      const pkg = await readJson(path.join(profilesDir, name, 'node_modules', COMPUTER_PLUGIN, 'package.json'), null).catch(() => null)
      if (pkg && pkg.name === COMPUTER_PLUGIN) {
        value.installed = true
        value.version = String(pkg.version ?? '') || null
        value.profile = name
        break
      }
    }
  } catch {
    /* 探测失败按未安装处理：这只是提示，不该影响别的功能 */
  }
  pluginCache = { at: now, home: base, value }
  return value
}

export { nowIso }
