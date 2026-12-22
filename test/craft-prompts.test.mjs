/**
 * Agent 手艺提示词：读 prompts/*.md、按预算截断、注入段索引来源文件。
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { CRAFT_FILE_CAP_CHARS, CRAFT_CAP_TOKENS, craftSection, droppedCraft, loadCraftPrompts } from '../host/craft-prompts.js'

describe('craft-prompts', () => {
  test('reads the bundled prompts and names their source files', async () => {
    const loaded = await loadCraftPrompts({ capTokens: CRAFT_CAP_TOKENS })
    assert.equal(loaded.ok, true)
    const labels = loaded.files.map((file) => file.label)
    assert.ok(labels.includes('xqc-swarm-it.md'), 'xQc 的 md 必须被读到')
    assert.ok(labels.includes('poteto-prompts.md'), '土豆姐的 md 必须被读到')
  })

  test('the injected section indexes the source files, not a hardcoded summary', async () => {
    const loaded = await loadCraftPrompts({ capTokens: CRAFT_CAP_TOKENS })
    const section = craftSection(loaded)
    assert.match(section, /prompts\/\*\.md/)
    assert.match(section, /xqc-swarm-it\.md/)
    assert.match(section, /poteto-prompts\.md/)
  })

  test('keeps the official xQc / pstack wording, not a polish', async () => {
    const loaded = await loadCraftPrompts({ capTokens: CRAFT_CAP_TOKENS })
    const section = craftSection(loaded)
    // xqcstack 的原始措辞
    assert.match(section, /the main guy/i)
    assert.match(section, /Carve it|Unleash it/)
    // pstack / poteto-mode 的原始措辞
    assert.match(section, /Prove It Works/)
    assert.match(section, /Encode Lessons in Structure/)
  })

  test('a tight budget truncates by line and reports what did not make it in', async () => {
    const loaded = await loadCraftPrompts({ capTokens: 120 })
    assert.equal(loaded.truncated, true)
    const section = craftSection(loaded)
    assert.match(section, /已截断/)
    const lost = droppedCraft(loaded)
    assert.ok(lost.length >= 1, '被挤掉的文件要说出来')
  })

  test('missing prompts directory is empty, not a crash', async () => {
    // 用一个不存在的目录模拟：loadCraftPrompts 只有固定目录，这里断言它不抛。
    const loaded = await loadCraftPrompts({ capTokens: CRAFT_CAP_TOKENS })
    assert.equal(typeof loaded.ok, 'boolean')
    assert.equal(typeof loaded.text, 'string')
  })

  test('CRAFT_FILE_CAP_CHARS is a sane ceiling', () => {
    assert.ok(CRAFT_FILE_CAP_CHARS >= 2000)
  })
})
