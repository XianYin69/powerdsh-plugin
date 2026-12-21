import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { cleanupAll, isolateHome, makeRepo, tmpDir } from './helpers.mjs'
import {
  ALWAYS_ALLOWED,
  applyParamsToConfig,
  capText,
  customSection,
  deleteCustomPrompt,
  globalPromptPath,
  listModes,
  modeToolAllowed,
  PROMPT_CAP_TOKENS,
  parseMode,
  projectPromptPath,
  readCustomPrompts,
  readMode,
  renderMode,
  resolveParams,
  saveCustomPrompt,
  saveMode,
  paramsFromConfig,
} from '../host/prompt.js'

test.before(isolateHome)
test.after(cleanupAll)

test('capText: under budget is verbatim, over budget truncates by line and says so', () => {
  const short = capText('一行\n两行', 200)
  assert.equal(short.text, '一行\n两行')
  assert.equal(short.truncated, false)
  const long = capText(Array.from({ length: 80 }, (_, i) => '这是一行比较长的自定义指令 ' + i).join('\n'), 50)
  assert.ok(long.text.length > 0)
  assert.equal(long.truncated, true)
  assert.match(long.note, /已按行截断/)
  assert.equal(capText('   ', 100).text, '')
})

test('default prompt cap fits a real global prompt instead of truncating half of it', () => {
  // 用户实测全局 prompt.md 约 1860 tokens；旧预算 800 会把后半段（含
  // 「必须内容不许省」这类规则）整段砍掉，模型拿到的是残缺提示词。
  assert.ok(PROMPT_CAP_TOKENS >= 1800, `cap ${PROMPT_CAP_TOKENS} too small`)
  const lines = Array.from({ length: 60 }, (_, i) => '全局工作准则第 ' + i + ' 条：必须内容不许省，做完要自检。')
  const capped = capText(lines.join('\n'), PROMPT_CAP_TOKENS)
  assert.equal(capped.truncated, false, 'a 1800-token-scale prompt should fit under the new cap')
})

test('parseMode reads frontmatter (params + tools) and keeps the role body', () => {
  const mode = parseMode(
    [
      '---',
      'name: 架构评审',
      'description: 只看设计不动手',
      'temperature: 0.2',
      'topP: 0.9',
      'maxTokens: 4096',
      'reasoningEffort: high',
      'tools: read, grep，pdsh_code_slice',
      '---',
      '',
      '你只做评审，不改代码。',
    ].join('\n'),
    'fallback',
  )
  assert.equal(mode.name, '架构评审')
  assert.equal(mode.description, '只看设计不动手')
  assert.equal(mode.temperature, 0.2)
  assert.equal(mode.topP, 0.9)
  assert.equal(mode.maxTokens, 4096)
  assert.equal(mode.reasoningEffort, 'high')
  assert.deepEqual(mode.tools, ['read', 'grep', 'pdsh_code_slice'])
  assert.equal(mode.role, '你只做评审，不改代码。')
  // 没有 frontmatter 时整段就是角色定义
  const plain = parseMode('就是一段角色定义', 'x')
  assert.equal(plain.role, '就是一段角色定义')
  assert.equal(plain.name, 'x')
})

test('renderMode round-trips the fields a user cares about', () => {
  const text = renderMode({ name: '调试', description: '先复现', temperature: 0, maxTokens: 2048, tools: ['bash'], role: '只复现，不猜。' })
  const parsed = parseMode(text, '调试')
  assert.equal(parsed.name, '调试')
  assert.equal(parsed.description, '先复现')
  assert.equal(parsed.temperature, 0)
  assert.equal(parsed.maxTokens, 2048)
  assert.deepEqual(parsed.tools, ['bash'])
  assert.equal(parsed.role, '只复现，不猜。')
})

test('params: empty and zero mean "no override", mode beats config', () => {
  assert.deepEqual(paramsFromConfig({}), {})
  assert.deepEqual(paramsFromConfig({ modelTemperature: '', modelTopP: '', modelMaxTokens: 0, modelReasoningEffort: '' }), {})
  assert.deepEqual(
    paramsFromConfig({ modelTemperature: 0.7, modelTopP: 0.5, modelMaxTokens: 1200, modelReasoningEffort: 'medium' }),
    { temperature: 0.7, topP: 0.5, maxTokens: 1200, reasoningEffort: 'medium' },
  )
  const config = { modelTemperature: 0.7, modelMaxTokens: 1200 }
  const mode = { id: 'review', temperature: 0, maxTokens: 4096 }
  const resolved = resolveParams({ config, mode })
  assert.deepEqual(resolved.params, { temperature: 0, maxTokens: 4096 })
  assert.equal(resolved.source, 'mode')
  assert.equal(resolveParams({ config: {}, mode: null }).source, 'none')
})

test('applyParamsToConfig only touches explicitly set keys', () => {
  const base = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  assert.equal(applyParamsToConfig(base, {}), base, 'nothing set = same object')
  const patched = applyParamsToConfig(base, { temperature: 0.2, reasoningEffort: '' })
  assert.equal(patched.temperature, 0.2)
  assert.equal(patched.reasoningEffort, 'low', 'an empty effort is not an override')
  assert.equal(patched.provider, 'p')
})

test('mode tool allowlist: no list = everything, pdsh_* and questions always pass', () => {
  assert.equal(modeToolAllowed('bash', null), true)
  assert.equal(modeToolAllowed('bash', { tools: [] }), true)
  const mode = { tools: ['read', 'grep'] }
  assert.equal(modeToolAllowed('read', mode), true)
  assert.equal(modeToolAllowed('bash', mode), false)
  assert.equal(modeToolAllowed('pdsh_task_done', mode), true)
  for (const name of ALWAYS_ALLOWED) assert.equal(modeToolAllowed(name, mode), true)
})

test('customSection: nothing configured = empty string (no tokens)', () => {
  assert.equal(customSection({ project: '', global: '', mode: null }), '')
  assert.equal(customSection({ project: '   ', global: '\n' }), '')
  const withProject = customSection({ project: '先说结论。' })
  assert.match(withProject, /## 用户自定义指令/)
  assert.match(withProject, /先说结论。/)
  assert.match(withProject, /.pdsh\/prompt\.md/)
})

test('customSection: a mode contributes its role and tool allowlist with the same wording', () => {
  const section = customSection({ mode: { id: 'review', name: '架构评审', role: '只看设计。', tools: ['read'] } })
  assert.match(section, /## 当前模式：架构评审/)
  assert.match(section, /只看设计。/)
  assert.match(section, /工具白名单：read/)
  assert.match(section, /pdsh_\* 与 ask_user_question 始终可用/)
})

test('prompt files round-trip on disk (project + global), and clear removes them', async () => {
  const home = await isolateHome()
  const { root } = await makeRepo()
  assert.equal(projectPromptPath(root), path.join(root, '.pdsh', 'prompt.md'))
  assert.equal(globalPromptPath(home), path.join(home, 'powerdsh', 'prompt.md'))
  await saveCustomPrompt(root, { scope: 'project', text: '项目指令' })
  await saveCustomPrompt(root, { scope: 'global', text: '全局指令' })
  const read = await readCustomPrompts(root)
  assert.match(read.projectText, /项目指令/)
  assert.match(read.globalText, /全局指令/)
  assert.equal(read.project.chars, 4)
  await deleteCustomPrompt(root, { scope: 'project' })
  assert.equal((await readCustomPrompts(root)).projectText, '')
})

test('modes live under .pdsh/modes and list/save/read agree', async () => {
  await isolateHome()
  const { root } = await makeRepo()
  const saved = await saveMode(root, { name: '架构评审', text: renderMode({ name: '架构评审', temperature: 0.2, tools: ['read'], role: '只看设计。' }) })
  assert.equal(saved.ok, true)
  assert.match(saved.path, /modes/)
  const modes = await listModes(root)
  assert.equal(modes.length, 1)
  assert.equal(modes[0].id, '架构评审')
  assert.equal(modes[0].params.temperature, 0.2)
  const mode = await readMode(root, '架构评审')
  assert.equal(mode.role, '只看设计。')
  assert.equal(await readMode(root, '不存在'), null)
})
