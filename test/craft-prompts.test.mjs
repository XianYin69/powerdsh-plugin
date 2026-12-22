/**
 * Agent 手艺提示词：完整原文在 prompts/*.md，注入段只给索引片段（仿 pdsh 记忆注入）。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { CRAFT_CAP_TOKENS, CRAFT_DESC_CHARS, craftSection, loadCraftIndex, loadCraftPrompts } from '../host/craft-prompts.js'

describe('craft-prompts (索引片段注入)', () => {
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

  test('注入段是索引片段，不含全文，且带默认主动 swarm 的适配', async () => {
    const entries = await loadCraftIndex()
    const section = craftSection(entries)
    assert.match(section, /索引/)
    assert.match(section, /完整原文在 prompts\/\*\.md/)
    assert.match(section, /自己 swarm/, '默认动作：不等用户喊，自己拆片')
    assert.match(section, /- swarm：/)
    // 索引里只给片段，不出现正文长段
    assert.doesNotMatch(section, /Carve it/, '正文细节不进索引，需要时 pdsh_file 读')
  })

  test('按预算截断，并标注未列入的 skill', async () => {
    const entries = await loadCraftIndex()
    const tight = craftSection(entries, { capTokens: 300 })
    assert.match(tight, /未列入|超出/)
  })

  test('空条目时返回空串', () => {
    assert.equal(craftSection([]), '')
    assert.equal(craftSection(null), '')
  })

  test('groups 逐人开关：只留启用的分组，全关返回空串', async () => {
    const entries = await loadCraftIndex()
    const onlyXqc = craftSection(entries, { groups: ['xqc'] })
    assert.match(onlyXqc, /### xQc（xqcstack）/)
    assert.doesNotMatch(onlyXqc, /### 土豆姐/)
    const onlyPoteto = craftSection(entries, { groups: ['poteto'] })
    assert.match(onlyPoteto, /### 土豆姐（poteto \/ pstack）/)
    assert.doesNotMatch(onlyPoteto, /### xQc/)
    assert.equal(craftSection(entries, { groups: [] }), '')
    const both = craftSection(entries, { groups: ['xqc', 'poteto'] })
    assert.match(both, /### xQc（xqcstack）/)
    assert.match(both, /### 土豆姐（poteto \/ pstack）/)
  })

  test('loadCraftPrompts 给索引文本并如实报告截断', async () => {
    const r = await loadCraftPrompts({ capTokens: CRAFT_CAP_TOKENS })
    assert.equal(typeof r.text, 'string')
    assert.ok(r.files.length >= 10)
    assert.equal(typeof r.truncated, 'boolean')
  })
})
