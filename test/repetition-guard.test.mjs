import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_REPEAT_GUARD_CONFIG,
  createRepeatGuard,
  findRepetition,
  repeatGuardLine,
  repeatRecoveryDecision,
  repetitionRecoveryDirective,
} from '../host/repetition-guard.js'

/** 造一个 text-delta 帧。 */
const text = (value) => ({ type: 'chunk', chunk: { type: 'text-delta', text: value } })
/** 造一个 reasoning-delta 帧。 */
const think = (value) => ({ type: 'chunk', chunk: { type: 'reasoning-delta', text: value } })

test('尾部同一单元连续重复才算命中，普通重复不算', () => {
  const hit = findRepetition('结论是这样。结论是这样。结论是这样。结论是这样。', { minUnit: 1, minRepeats: 4 })
  assert.ok(hit)
  assert.equal(hit.unit, '结论是这样。')
  assert.ok(hit.repeats >= 4)
  assert.equal(findRepetition('结论是这样。', { minUnit: 1, minRepeats: 4 }), null)
})

test('中间有别的内容就不算复读（只看尾部）', () => {
  const body = '结论是这样。结论是这样。换句话说，结论是这样。结论是这样。'
  assert.equal(findRepetition(body, { minUnit: 1, minRepeats: 4 }), null)
})

test('带空格/换行的复读也能命中', () => {
  const hit = findRepetition('2/2/ 2/2/ 2/2/ 2/2/ ', { minUnit: 1, minRepeats: 4 })
  assert.ok(hit, '带空格的复读也要能命中')
  assert.ok(hit.repeats >= 4)
  // 换行分隔的复读：单元里含换行也算命中（去空白那一路是兜底）。
  const broken = findRepetition('2/2/\n2/2/\n2/2/\n2/2/\n', { minUnit: 1, minRepeats: 4 })
  assert.ok(broken, '换行分隔的复读也要能命中')
  assert.ok(broken.repeats >= 4)
  // 真正靠「去空白」才命中的形状：单元里含空格，原文不成块，去空白后才成块。
  const unit = '答案是 42 号'
  const split = findRepetition(`${unit}。${unit}。${unit}。${unit}。`, { minUnit: 8, minRepeats: 4 })
  assert.ok(split, '空格把单元拆开也要能命中')
})

test('构建号里的连续数字/标点不算复读（单字符平凡单元不误杀）', () => {
  // 实测误杀：完整构建号 `..._00-0000000000` 的尾段「0」连续 6 次被熔断。
  assert.equal(findRepetition('build/IV0000-GAMR00115_00-0000000000', { minUnit: 1, minRepeats: 4 }), null)
  assert.equal(findRepetition('...----....0000000000', { minUnit: 1, minRepeats: 4 }), null)
  // 有结构的短单元仍可命中，别把真复读一起放过。
  const hit = findRepetition('2/2/2/2/2/2/', { minUnit: 1, minRepeats: 4 })
  assert.ok(hit)
  assert.equal(hit.unit, '2/')
})

test('Markdown 表格分隔行不算复读（纯标点结构单元）', () => {
  // 实测误杀：思维链里反复画 `|---|---|` 表格，被判成同一单元连续重复并熔断。
  assert.equal(findRepetition('|---|---|'.repeat(5), { minUnit: 3, minRepeats: 3 }), null)
  assert.equal(findRepetition('| --- | --- | --- |'.repeat(4), { minUnit: 4, minRepeats: 3 }), null)
  assert.equal(findRepetition('------'.repeat(6), { minUnit: 3, minRepeats: 4 }), null)
  // 带字母/数字的单元仍可命中，别把真复读一起放过。
  const hit = findRepetition('结论|---|'.repeat(5), { minUnit: 4, minRepeats: 4 })
  assert.ok(hit, '含文字的表格行复读仍要命中')
})

test('重复次数会往前多算几轮', () => {
  const hit = findRepetition('abc'.repeat(6), { minUnit: 3, minRepeats: 4 })
  assert.ok(hit)
  assert.equal(hit.repeats, 6)
  assert.equal(hit.period, 3)
})

test('真实 guard 链路：构建号尾段不触发输出熔断（即便 minUnit 显式设为 1）', () => {
  const guard = createRepeatGuard({ repeatOutputMinUnit: 1, repeatOutputMinRepeats: 4 })
  guard.start('s1')
  const hit = guard.observe('s1', text('build/IV0000-GAMR00115_00-0000000000'))
  assert.equal(hit, null, '构建号里的连续 0 不该熔断')
})

test('输出通道到阈值就命中，思考通道阈值更宽', () => {
  const guard = createRepeatGuard({ repeatOutputMinRepeats: 4, repeatThinkingMinUnit: 6, repeatThinkingMinRepeats: 5 })
  guard.start('s1')
  assert.equal(guard.observe('s1', text('结论。'.repeat(3))), null, '三次还不够')
  const hit = guard.observe('s1', text('结论。'))
  assert.ok(hit, '第四次命中输出复读')
  assert.equal(hit.kind, 'output')
})

test('思考通道用更宽的判据：短单元不误杀', () => {
  const guard = createRepeatGuard({ repeatThinkingMinUnit: 6, repeatThinkingMinRepeats: 5 })
  guard.start('s1')
  assert.equal(guard.observe('s1', think('嗯。'.repeat(6))), null, '单元太短，不算复读')
  const hit = guard.observe('s1', think('再确认一遍这个结论'.repeat(5)))
  assert.ok(hit, '长单元连续重复才算思考复读')
  assert.equal(hit.kind, 'thinking')
})

test('按会话配置阈值：别的会话 configure 不会改掉本会话的判据', () => {
  const guard = createRepeatGuard({ repeatOutputMinRepeats: 4 })
  guard.configureFor('a', { repeatOutputMinRepeats: 2 })
  guard.configureFor('b', { repeatOutputMinRepeats: 6 })
  // 后再来一次全局 configure（别的项目的 /state 轮询），不该影响 a/b。
  guard.configure({ repeatOutputMinRepeats: 4 })
  const s2 = '结论。'.repeat(2)
  assert.ok(guard.observe('a', text(s2)), 'a 的阈值 2 仍在：2 次即命中')
  assert.equal(guard.observe('b', text(s2)), null, 'b 的阈值 6 仍在：2 次不够')
  guard.start('b')
  assert.ok(guard.observe('b', text('结论。'.repeat(6))), 'b 到 6 次才命中')
})

test('关闭开关后一律不命中', () => {
  const guard = createRepeatGuard({ repeatGuard: false })
  guard.start('s1')
  assert.equal(guard.observe('s1', text('x'.repeat(50))), null)
})

test('命中后同一会话不再重复报，take 取走一次后复位', () => {
  const guard = createRepeatGuard({ repeatOutputMinRepeats: 4 })
  guard.start('s1')
  guard.observe('s1', text('结论。'.repeat(4)))
  assert.equal(guard.observe('s1', text('。')), null, '一次尝试只报一次')
  const taken = guard.take('s1')
  assert.equal(taken.kind, 'output')
  assert.equal(guard.take('s1'), null, '证据只给一次')
})

test('end 帧清缓冲但保留命中证据（turn/end 之后才取）', () => {
  const guard = createRepeatGuard({ repeatOutputMinRepeats: 4 })
  guard.start('s1')
  guard.observe('s1', text('结论。'.repeat(4)))
  guard.end('s1')
  const taken = guard.take('s1')
  assert.ok(taken, 'end 帧之后证据还在')
  assert.equal(taken.kind, 'output')
})

test('新的 start 帧清掉上一轮的缓冲，避免跨尝试拼出假复读', () => {
  const guard = createRepeatGuard({ repeatOutputMinRepeats: 4 })
  guard.start('s1')
  guard.observe('s1', text('结论。'.repeat(2)))
  guard.start('s1')
  assert.equal(guard.observe('s1', text('结论。'.repeat(2))), null, '两轮各两次不算复读')
})

test('没人取走的命中证据会被下一次 start 清掉（否则检测永久失效）', () => {
  // 回归：上一轮的证据若没被 turn/end 取走（那一轮不是以 hook 原因收尾），
  // tripped 会永远挂着，observe 见到它就直接返回 null——这个会话再也不熔断。
  const guard = createRepeatGuard({ repeatOutputMinRepeats: 4 })
  guard.start('s1')
  guard.observe('s1', text('结论。'.repeat(4)))
  assert.ok(guard.snapshot('s1').tripped, '证据挂上了')
  guard.start('s1')
  assert.equal(guard.snapshot('s1').tripped, null, '新的尝试开始 → 旧的证据作废')
  guard.observe('s1', text('结论。'.repeat(4)))
  assert.ok(guard.snapshot('s1').tripped, '检测重新生效')
})

test('会话之间互不干扰：各自独立计数，也不吃别的会话的命中状态', () => {
  const guard = createRepeatGuard({ repeatOutputMinRepeats: 4 })
  guard.start('a')
  guard.observe('a', text('结论。'.repeat(2)))
  // a 累积了两段，还没到 4；b 是新会话，自己的缓冲是空的，不能算上 a 的。
  guard.start('b')
  assert.equal(guard.snapshot('b').textChars, 0)
  const hit = guard.observe('b', text('结论。'.repeat(4)))
  assert.ok(hit, 'b 自己的 4 个字符就能命中（状态是独立的，不是继承 a 的）')
  assert.equal(guard.snapshot('a').textChars, 6, 'a 的缓冲没被 b 影响')
})

test('思考长度上限可以单独开（默认关）', () => {
  // 用一段**不重复**的长文本：默认不按长度熔断（否则会被复读判据先命中）。
  const varied = Array.from({ length: 900 }, (_, i) => String.fromCharCode(0x4e00 + (i % 2000))).join('')
  const off = createRepeatGuard({ repeatThinkingMinRepeats: 9999 })
  off.start('s1')
  assert.equal(off.observe('s1', think(varied)), null, '默认不按长度熔断')
  const on = createRepeatGuard({ repeatThinkingMaxChars: 100 })
  on.start('s1')
  const hit = on.observe('s1', think(varied))
  assert.ok(hit)
  assert.equal(hit.kind, 'thinking')
  assert.equal(hit.detection.reason, 'thinking-too-long')
})

test('恢复指令要求不复述、并给出思考上限', () => {
  const text1 = repetitionRecoveryDirective({ kind: 'output', detection: { unit: '结论是这样。', repeats: 7 }, round: 1, maxRounds: 3 })
  assert.match(text1, /重复熔断 1\/3/)
  assert.match(text1, /禁止复述/)
  assert.match(text1, /连续重复 7 次/)
  assert.match(text1, /思维链要短/)
})

test('恢复指令在最后一轮收紧：直接交结论', () => {
  const last = repetitionRecoveryDirective({ kind: 'thinking', detection: { unit: 'abc', repeats: 5 }, round: 3, maxRounds: 3 })
  assert.match(last, /直接交付你已有的结论并停下/)
})

test('诊断一行说明当前状态', () => {
  const guard = createRepeatGuard({})
  guard.start('s1')
  const line = repeatGuardLine({ snapshot: guard.snapshot('s1') })
  assert.match(line, /重复熔断：开/)
  guard.observe('s1', text('结论。'.repeat(4)))
  const hit = repeatGuardLine({ snapshot: guard.snapshot('s1') })
  assert.match(hit, /命中 output/)
})

test('默认配置是保守的：输出 4 次、思考 5 次且单元更长', () => {
  assert.equal(DEFAULT_REPEAT_GUARD_CONFIG.repeatGuard, true)
  assert.equal(DEFAULT_REPEAT_GUARD_CONFIG.repeatOutputMinRepeats, 4)
  assert.equal(DEFAULT_REPEAT_GUARD_CONFIG.repeatThinkingMinRepeats, 5)
  assert.equal(DEFAULT_REPEAT_GUARD_CONFIG.repeatThinkingMinUnit, 6)
  assert.equal(DEFAULT_REPEAT_GUARD_CONFIG.repeatThinkingMaxChars, 0)
})

test('恢复预算可自定义：熔断轮累加，到上限就停', () => {
  let used = 0
  const step = (hit) => repeatRecoveryDecision({ hit, reason: hit ? 'aborted' : 'completed', lastAssistant: '正常输出', used, maxRounds: 5 })
  // 自定义 5 轮：前 5 次都能恢复
  for (let i = 1; i <= 5; i += 1) {
    const r = step(true)
    assert.equal(r.recover, true, `第 ${i} 次仍可恢复`)
    assert.equal(r.round, i)
    assert.equal(r.maxRounds, 5)
    used = r.count
  }
  const over = step(true)
  assert.equal(over.exhausted, true, '超过 5 次就停')
  assert.equal(over.recover, false)
  assert.equal(over.count, 0, '用尽后计数清零')
})

test('默认上限 3 轮，0 表示熔断后不再恢复', () => {
  assert.equal(DEFAULT_REPEAT_GUARD_CONFIG.repeatRecoveryMaxRounds, 3)
  assert.equal(repeatRecoveryDecision({ hit: true, used: 0, maxRounds: 3 }).recover, true)
  assert.equal(repeatRecoveryDecision({ hit: true, used: 2, maxRounds: 3 }).recover, true)
  const over = repeatRecoveryDecision({ hit: true, used: 3, maxRounds: 3 })
  assert.equal(over.exhausted, true)
  // 0 = 关掉恢复
  const off = repeatRecoveryDecision({ hit: true, used: 0, maxRounds: 0 })
  assert.equal(off.exhausted, true, '0 轮预算：一次都不恢复')
})

test('模型恢复正常输出后计数归零（重置）', () => {
  // 连续熔断 2 次后，这一轮正常输出了 → 计数归零
  const reset = repeatRecoveryDecision({ hit: false, reason: 'completed', lastAssistant: '结论：三处都改好了。', used: 2, maxRounds: 3 })
  assert.equal(reset.reset, true, '恢复正常输出 → 计数归零')
  assert.equal(reset.count, 0)
  // 归零后又能拿到完整预算
  assert.equal(repeatRecoveryDecision({ hit: true, used: reset.count, maxRounds: 3 }).round, 1, '下一次熔断从 1 重新起算')
})

test('出错 / 被取消 / 空输出都不算恢复，计数保留', () => {
  for (const reason of ['error', 'aborted', 'cancelled']) {
    const r = repeatRecoveryDecision({ hit: false, reason, lastAssistant: '有文字', used: 2, maxRounds: 3 })
    assert.equal(r.reset, false, `${reason} 不重置`)
    assert.equal(r.count, 2)
  }
  const empty = repeatRecoveryDecision({ hit: false, reason: 'completed', lastAssistant: '   ', used: 2, maxRounds: 3 })
  assert.equal(empty.reset, false, '没有实际输出不算恢复')
  assert.equal(empty.count, 2)
})
