/**
 * Agent 手艺提示词：根节点全文「做任务前必读」 + 其余只给索引片段（仿 pdsh 记忆注入）。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { CRAFT_CAP_TOKENS, CRAFT_DESC_CHARS, CRAFT_MUST_READ, craftSection, loadCraftIndex, loadCraftPrompts } from '../host/craft-prompts.js'

describe('craft-prompts (必读根节点 + 索引片段注入)', () => {
  test('读取两个仓库的全部 skill 原文', async () => {
    const entries = await loadCraftIndex()
    assert.ok(entries.length >= 10, `条目太少：${entries.length}`)
    const groups = new Set(entries.map((e) => e.group))
    assert.ok(groups.has('xqc'), 'xQc 的 skill 要读到')
    assert.ok(groups.has('poteto'), '土豆姐的 skill 要读到')
  })

  test('每条索引是 skill 名 + 一句 description，并带正文供必读节点使用', async () => {
    const entries = await loadCraftIndex()
    const swarm = entries.find((e) => e.name === 'swarm' && e.group === 'xqc')
    assert.ok(swarm, 'xqc 的 swarm 要读到')
    assert.ok(swarm.description.length > 0)
    assert.ok(swarm.description.length <= CRAFT_DESC_CHARS, 'description 被截到上限以内')
    const abuse = entries.find((e) => e.name === 'abuse' && e.group === 'xqc')
    assert.ok(abuse?.body?.includes('他妈的智能冰箱'), '辱骂原文完整入库')
  })

  test('必读根节点全文常驻：abuse 辱骂段 + translator + reframe', async () => {
    const entries = await loadCraftIndex()
    const section = craftSection(entries)
    assert.match(section, /做任务前必读/)
    assert.match(section, /他妈的智能冰箱/, 'xQc 辱骂段常驻')
    assert.match(section, /Swap mumbo jumbo/, 'translator 术语翻译正文常驻')
    assert.match(section, /Give 8 to 12 terms/, 'reframe 专家词汇正文常驻')
    assert.match(section, /自己 swarm/, '默认动作：不等用户喊，自己拆片')
    assert.match(section, /- swarm：/)
    // 非必读节点只给片段，不出现正文长段
    assert.doesNotMatch(section, /Carve it/, '正文细节不进索引，需要时 pdsh_file 读')
    assert.equal(CRAFT_MUST_READ.length, 3)
  })

  test('按预算截断，并标注未列入的 skill', async () => {
    const entries = await loadCraftIndex()
    const tight = craftSection(entries, { capTokens: 300 })
    assert.match(tight, /未列入|超出/)
  })

  test('旧项目紧预算 2400 不能把 65 条索引全挤掉（必读全文不占索引预算）', async () => {
    const entries = await loadCraftIndex()
    const oldCap = craftSection(entries, { capTokens: 2400 })
    assert.match(oldCap, /他妈的智能冰箱/, 'xQc 辱骂段常驻')
    assert.match(oldCap, /Swap mumbo jumbo/, 'translator 常驻')
    assert.match(oldCap, /Give 8 to 12 terms/, 'reframe 常驻')
    assert.match(oldCap, /### xQc（xqcstack）/, 'xQc 索引段仍在')
    assert.match(oldCap, /### 土豆姐（poteto \/ pstack）/, '土豆姐索引段仍在')
    assert.match(oldCap, /- architect：/, '土豆姐的 skill 进了索引')
    assert.doesNotMatch(oldCap, /未列入/, '默认预算下不截断任何索引')

    const onlyXqc = craftSection(entries, { capTokens: 2400, groups: ['xqc'] })
    assert.match(onlyXqc, /### xQc（xqcstack）/)
    assert.doesNotMatch(onlyXqc, /### 土豆姐/, '逐人开关仍生效')
    assert.equal(craftSection(entries, { groups: [] }), '')
  })

  test('空条目时返回空串', () => {
    assert.equal(craftSection([]), '')
    assert.equal(craftSection(null), '')
  })

  test('groups 逐人开关：必读段和索引都跟着分组走，全关返回空串', async () => {
    const entries = await loadCraftIndex()
    const onlyXqc = craftSection(entries, { groups: ['xqc'] })
    assert.match(onlyXqc, /### xQc（xqcstack）/)
    assert.match(onlyXqc, /他妈的智能冰箱/, 'xQc 开 → abuse 常驻')
    assert.match(onlyXqc, /Swap mumbo jumbo/, 'xQc 开 → translator 常驻')
    assert.doesNotMatch(onlyXqc, /Give 8 to 12 terms/, 'poteto 关 → reframe 不注入')
    assert.doesNotMatch(onlyXqc, /### 土豆姐/)

    const onlyPoteto = craftSection(entries, { groups: ['poteto'] })
    assert.match(onlyPoteto, /### 土豆姐（poteto \/ pstack）/)
    assert.match(onlyPoteto, /Give 8 to 12 terms/, 'poteto 开 → reframe 常驻')
    assert.doesNotMatch(onlyPoteto, /他妈的智能冰箱/, 'xQc 关 → abuse 不注入')
    assert.doesNotMatch(onlyPoteto, /Swap mumbo jumbo/, 'xQc 关 → translator 不注入')
    assert.doesNotMatch(onlyPoteto, /### xQc/)

    assert.equal(craftSection(entries, { groups: [] }), '')
    const both = craftSection(entries, { groups: ['xqc', 'poteto'] })
    assert.match(both, /### xQc（xqcstack）/)
    assert.match(both, /### 土豆姐（poteto \/ pstack）/)
  })

  test('loadCraftPrompts 给注入文本并如实报告截断', async () => {
    const r = await loadCraftPrompts({ capTokens: CRAFT_CAP_TOKENS })
    assert.equal(typeof r.text, 'string')
    assert.ok(r.files.length >= 10)
    assert.equal(typeof r.truncated, 'boolean')
  })
})
