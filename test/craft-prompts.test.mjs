/**
 * Agent 手艺提示词：根节点全文「做任务前必读」 + 其余只给索引片段（仿 pdsh 记忆注入）。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { CRAFT_CAP_TOKENS, CRAFT_DESC_CHARS, craftSection, loadCraftIndex, loadCraftPrompts } from '../host/craft-prompts.js'

describe('craft-prompts (索引注入 + pdsh_file 读取指引)', () => {
  test('读取两个仓库的全部 skill 原文', async () => {
    const entries = await loadCraftIndex()
    assert.ok(entries.length >= 10, `条目太少：${entries.length}`)
    const groups = new Set(entries.map((e) => e.group))
    assert.ok(groups.has('xqc'), 'xQc 的 skill 要读到')
    assert.ok(groups.has('poteto'), '土豆姐的 skill 要读到')
  })

  test('每条索引是 skill 名 + 一句 description', async () => {
    const entries = await loadCraftIndex()
    const swarm = entries.find((e) => e.name === 'swarm' && e.group === 'xqc')
    assert.ok(swarm, 'xqc 的 swarm 要读到')
    assert.ok(swarm.description.length > 0)
    assert.ok(swarm.description.length <= CRAFT_DESC_CHARS, 'description 被截到上限以内')
  })

  test('只给索引：全文正文不常驻，但开关开的组要引导用 pdsh_file 读原文', async () => {
    const entries = await loadCraftIndex()
    const section = craftSection(entries)
    assert.doesNotMatch(section, /他妈的智能冰箱/, 'abuse 全文不常驻')
    assert.doesNotMatch(section, /Swap mumbo jumbo/, 'translator 全文不常驻')
    assert.doesNotMatch(section, /Give 8 to 12 terms/, 'reframe 全文不常驻')
    assert.match(section, /### xQc（xqcstack）/)
    assert.match(section, /### 土豆姐（poteto \/ pstack）/)
    assert.match(section, /prompts\/xqc\/<name>\.md/)
    assert.match(section, /prompts\/poteto\/<name>\.md/)
    assert.match(section, /只读了索引不算读过原文/)
    assert.match(section, /自己 swarm/, '默认动作：不等用户喊，自己拆片')
    assert.match(section, /不止许愿编程/, '施压范围是任何目标')
  })

  test('按预算截断，并标注未列入的 skill', async () => {
    const entries = await loadCraftIndex()
    const tight = craftSection(entries, { capTokens: 300 })
    assert.match(tight, /未列入|超出/)
  })

  test('旧项目紧预算 2400 不能把 65 条索引全挤掉', async () => {
    const entries = await loadCraftIndex()
    const oldCap = craftSection(entries, { capTokens: 2400 })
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

  test('groups 逐人开关：索引段和读取指引都跟着分组走，全关返回空串', async () => {
    const entries = await loadCraftIndex()
    const onlyXqc = craftSection(entries, { groups: ['xqc'] })
    assert.match(onlyXqc, /### xQc（xqcstack）/)
    assert.match(onlyXqc, /prompts\/xqc\/<name>\.md/, 'xQc 开 → 指引读 xqc 原文')
    assert.doesNotMatch(onlyXqc, /### 土豆姐/)
    assert.doesNotMatch(onlyXqc, /prompts\/poteto/, 'poteto 关 → 不给 poteto 指引')

    const onlyPoteto = craftSection(entries, { groups: ['poteto'] })
    assert.match(onlyPoteto, /### 土豆姐（poteto \/ pstack）/)
    assert.match(onlyPoteto, /prompts\/poteto\/<name>\.md/, 'poteto 开 → 指引读 poteto 原文')
    assert.doesNotMatch(onlyPoteto, /### xQc/)
    assert.doesNotMatch(onlyPoteto, /prompts\/xqc/, 'xQc 关 → 不给 xqc 指引')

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
