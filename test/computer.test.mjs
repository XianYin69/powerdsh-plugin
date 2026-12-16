import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { cleanupAll, isolateHome, tmpDir } from './helpers.mjs'
import {
  COMPUTER_PLUGIN,
  COMPUTER_REPO,
  DEFAULT_DESKTOP_BUDGET,
  DEFAULT_SCREEN,
  DESKTOP_RECENT_MS,
  MAX_HISTORY,
  applyEvent,
  cheapLadder,
  computerCapabilitySection,
  computerPath,
  computerPromptSection,
  desktopAdvice,
  desktopPlan,
  desktopRecent,
  desktopSummary,
  detectComputerPlugin,
  emptyLedger,
  normalizeLedger,
  readDesktop,
  screenshotTokens,
  writeDesktop,
} from '../host/computer.js'

test.before(isolateHome)
test.after(cleanupAll)

test('screenshot tokens: pixel area / 750, garbage falls back to 1920x1080', () => {
  assert.equal(screenshotTokens({ width: 1920, height: 1080 }), 2765)
  assert.equal(screenshotTokens({ width: 800, height: 600 }), 640)
  assert.equal(screenshotTokens(), 2765)
  assert.equal(screenshotTokens({ width: 0, height: -1 }), 2765)
  assert.equal(screenshotTokens({ width: 'x', height: null }), 2765)
})

test('cheap ladder: text first, pixels last, only the shot carries image tokens', () => {
  const ladder = cheapLadder({ hasUia: true, hasOcr: true })
  assert.deepEqual(ladder.map((step) => step.step), ['script', 'uia', 'ocr', 'plan', 'shot', 'act', 'verify'])
  const imageSteps = ladder.filter((step) => step.imageTokens > 0).map((step) => step.step)
  assert.deepEqual(imageSteps, ['shot'])
  assert.equal(ladder.find((step) => step.step === 'shot').imageTokens, screenshotTokens())
  // 脚本优先永远排第一：AT-SPI 动作不占鼠标键盘，一次往返做完一串
  assert.equal(ladder[0].step, 'script')
  assert.equal(ladder[0].imageTokens, 0)
  const textOnly = cheapLadder({ hasUia: false, hasOcr: false })
  assert.deepEqual(textOnly.map((step) => step.step), ['script', 'plan', 'shot', 'act', 'verify'])
})

test('desktop plan: budget, per-shot cost, planned vs worst-case estimate', () => {
  const plan = desktopPlan({ goal: '给 Excel 加一列', budget: 12, screen: { width: 1280, height: 720 } })
  assert.equal(plan.budget, 12)
  assert.equal(plan.perShot, Math.ceil((1280 * 720) / 750))
  assert.equal(plan.plannedShots, 3)
  assert.ok(plan.plannedTokens < plan.worstTokens, 'planned must be cheaper than worst case')
  assert.equal(plan.worstTokens, plan.perShot * 12)
  assert.equal(plan.goal, '给 Excel 加一列')
  assert.ok(plan.rules.length >= 6)
  const bad = desktopPlan({ budget: 'nope' })
  assert.equal(bad.budget, DEFAULT_DESKTOP_BUDGET)
  assert.equal(bad.screen.width, DEFAULT_SCREEN.width)
})

test('ledger events: plan opens a run, screenshots count, done closes it into history', () => {
  let ledger = emptyLedger({ budget: 10 })
  ledger = applyEvent(ledger, { kind: 'plan', goal: '装一个软件' }, 1000)
  assert.equal(ledger.run.status, 'open')
  assert.equal(ledger.run.goal, '装一个软件')
  ledger = applyEvent(ledger, { kind: 'screenshot', screen: { width: 800, height: 600 } }, 2000)
  ledger = applyEvent(ledger, { kind: 'screenshot', screenshots: 2, tokens: 5000 }, 3000)
  assert.equal(ledger.run.shots, 3)
  assert.equal(ledger.run.tokens, 640 + 5000)
  ledger = applyEvent(ledger, { kind: 'done' }, 4000)
  assert.equal(ledger.run, null)
  assert.equal(ledger.history.length, 1)
  assert.equal(ledger.history[0].shots, 3)
  assert.equal(ledger.history[0].status, 'done')
})

test('a note without plan still opens a run, so stray screenshots stay inside the budget', () => {
  const ledger = applyEvent(emptyLedger({ budget: 5 }), { kind: 'screenshot' }, 1000)
  assert.ok(ledger.run, 'implicit run created')
  assert.equal(ledger.run.shots, 1)
  assert.equal(ledger.run.tokens, screenshotTokens())
})

test('abort closes the run as aborted; reset drops everything', () => {
  let ledger = applyEvent(emptyLedger(), { kind: 'plan', goal: 'x' }, 1000)
  ledger = applyEvent(ledger, { kind: 'abort' }, 2000)
  assert.equal(ledger.history[0].status, 'aborted')
  const reset = applyEvent(ledger, { kind: 'reset' }, 3000)
  assert.equal(reset.run, null)
  assert.equal(reset.history.length, 0)
})

test('history is capped, oldest entries fall off', () => {
  let ledger = emptyLedger()
  for (let i = 0; i < MAX_HISTORY + 5; i += 1) {
    ledger = applyEvent(ledger, { kind: 'plan', goal: 'run ' + i }, 1000 + i)
    ledger = applyEvent(ledger, { kind: 'done' }, 2000 + i)
  }
  assert.equal(ledger.history.length, MAX_HISTORY)
  assert.equal(ledger.history[0].goal, 'run ' + (MAX_HISTORY + 4))
})

test('normalize: garbage ledger degrades to an empty one instead of throwing', () => {
  const empty = normalizeLedger(null)
  assert.equal(empty.run, null)
  assert.equal(empty.budget, DEFAULT_DESKTOP_BUDGET)
  const weird = normalizeLedger({ budget: 'x', run: 'nope', history: 'nope' })
  assert.equal(weird.run, null)
  assert.deepEqual(weird.history, [])
  assert.equal(weird.budget, DEFAULT_DESKTOP_BUDGET)
  const kept = normalizeLedger({ budget: 7, run: { goal: 'g', shots: '3', tokens: '900' } })
  assert.equal(kept.budget, 7)
  assert.equal(kept.run.shots, 3, 'numeric strings are parsed, not dropped')
  assert.equal(normalizeLedger({ run: { shots: 'nope' } }).run.shots, 0, 'junk clamps to 0, not NaN')
})

test('recency: only the last 45 minutes of desktop activity counts', () => {
  const ledger = applyEvent(emptyLedger(), { kind: 'plan', goal: 'x' }, 1_000_000)
  assert.equal(desktopRecent(ledger, 1_000_000 + 1000), true)
  assert.equal(desktopRecent(ledger, 1_000_000 + DESKTOP_RECENT_MS + 1), false)
  assert.equal(desktopRecent(emptyLedger(), Date.now()), false)
})

test('prompt section: empty without activity, concrete numbers with activity', () => {
  assert.equal(computerPromptSection(emptyLedger()), '')
  const ledger = applyEvent(emptyLedger({ budget: 40 }), { kind: 'plan', goal: 'x' }, Date.now())
  const text = computerPromptSection(ledger)
  assert.match(text, /先读文本后截图/)
  assert.match(text, /截图 0\/40/)
  assert.match(text, /computer_ask/)
})

test('capability section: nothing when the plugin is absent, repo hint when present', () => {
  assert.equal(computerCapabilitySection({ installed: false }, emptyLedger()), '')
  const text = computerCapabilitySection({ installed: true }, emptyLedger())
  assert.match(text, new RegExp(COMPUTER_PLUGIN))
  assert.ok(text.includes(COMPUTER_REPO))
  const active = applyEvent(emptyLedger(), { kind: 'plan', goal: 'x' }, Date.now())
  assert.equal(computerCapabilitySection({ installed: true }, active), computerPromptSection(active))
})

test('desktopAdvice always names the next move', () => {
  assert.match(desktopAdvice(desktopSummary(emptyLedger()), { installed: false }), /dsh plugin add/)
  const over = desktopSummary(applyEvent(emptyLedger({ budget: 3 }), { kind: 'screenshot', screenshots: 3 }, Date.now()))
  assert.equal(over.remaining, 0)
  assert.match(desktopAdvice(over, { installed: true }), /预算用完/)
  const half = desktopSummary(applyEvent(emptyLedger({ budget: 4 }), { kind: 'screenshot', screenshots: 2 }, Date.now()))
  assert.match(desktopAdvice(half, { installed: true }), /预算过半/)
})

test('desktop summary splits text reads from screenshots (where the money goes)', () => {
  let ledger = applyEvent(emptyLedger({ budget: 4 }), { kind: 'plan', goal: 'x' }, 1000)
  ledger = applyEvent(ledger, { kind: 'uia' }, 2000)
  ledger = applyEvent(ledger, { kind: 'ocr' }, 3000)
  ledger = applyEvent(ledger, { kind: 'screenshot' }, 4000)
  const summary = desktopSummary(ledger, { now: 4000 })
  assert.equal(summary.textOps, 2)
  assert.equal(summary.used, 1)
  assert.equal(summary.kindsText, '文 2 · 图 1')
  assert.match(desktopAdvice(summary, { installed: true }), /文 2 次 \/ 图 1 张/)
})

test('ledger roundtrip on disk: write creates .pdsh, read returns the same numbers', async () => {
  const dir = await tmpDir('pdsh-computer-')
  const ledger = applyEvent(emptyLedger({ budget: 9 }), { kind: 'plan', goal: '桌面任务' }, 5000)
  await writeDesktop(dir, ledger)
  const file = computerPath(dir)
  assert.ok((await fs.stat(file)).isFile())
  const back = await readDesktop(dir, { budget: 9 })
  assert.equal(back.budget, 9)
  assert.equal(back.run.goal, '桌面任务')
  const missing = await readDesktop(path.join(dir, 'nope'), { budget: 12 })
  assert.equal(missing.budget, 12)
  assert.equal(missing.run, null)
})

test('plugin detection: reads the profile manifest, caches, and reports the version', async () => {
  const home = await tmpDir('pdsh-home-detect-')
  const fake = path.join(home, 'profiles', 'desktop', 'node_modules', COMPUTER_PLUGIN)
  await fs.mkdir(fake, { recursive: true })
  await fs.writeFile(path.join(fake, 'package.json'), JSON.stringify({ name: COMPUTER_PLUGIN, version: '9.9.9' }))
  const found = await detectComputerPlugin({ home, fresh: true })
  assert.equal(found.installed, true)
  assert.equal(found.version, '9.9.9')
  assert.equal(found.profile, 'desktop')
  const cached = await detectComputerPlugin({ home })
  assert.equal(cached.version, '9.9.9')
  const none = await detectComputerPlugin({ home: await tmpDir('pdsh-home-empty-'), fresh: true })
  assert.equal(none.installed, false)
})
