/**
 * Agent 预设：`cordis.patch.yml` 里那条 `preset-pdsh`。
 *
 * 预设是**纯声明**，没有运行时代码，所以这里测的是它能被测的东西：
 *   - 结构合法（每行有 id 与 name、id 不重复）——结构错的声明在 Loader 激活期
 *     才报，届时整个预设从名单上「无法组成会话」，而不是当场红；
 *   - 装的是 pdsh 的**补集**，不重复造执行面（没有第二个 shell）；
 *   - 宿主行 `powerdsh` 还在——工具是 profile 级的，切预设不该把它们弄丢。
 *
 * 不测「装完能用」：那要重启 DSH 才看得见，属于人肉验证。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const text = await fs.readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
const lines = text.split('\n')

// 缩进即层级：顶层项 `- insert:` 在 0 格，Loader 行 4 格，config 键 8 格，
// 预设 plugins 的条目 10 格，组内条目 14 格。改缩进就是改结构，所以测试直接按格数认。
const TOP = 0
const ROW = 4
const PLUGIN = 10
const NESTED = 14

const indentOf = (line) => line.length - line.trimStart().length
const idAt = (line, spaces) => {
  const match = line.match(new RegExp(`^ {${spaces}}- id: (.+)$`))
  return match ? match[1].trim() : null
}

/** 顶层项起始行号。 */
const topStarts = () => lines.map((line, index) => (indentOf(line) === TOP && /^- /.test(line) ? index : -1)).filter((index) => index >= 0)

/** 第 index 个顶层项覆盖的行。 */
function blockOf(index) {
  const next = topStarts().find((start) => start > index)
  return lines.slice(index, next === undefined ? lines.length : next)
}

const blocks = topStarts().map(blockOf)
const rowIds = (block) => block.map((line) => idAt(line, ROW)).filter(Boolean)
const allRowIds = blocks.flatMap(rowIds)

/** 预设那条 insert 块。 */
const presetBlock = () => {
  const found = blocks.find((block) => rowIds(block).includes('preset-pdsh'))
  assert.ok(found, '找不到 preset-pdsh 声明')
  return found
}
const pluginIds = (block) => block.map((line) => idAt(line, PLUGIN)).filter(Boolean)
const nestedIds = (block) => block.map((line) => idAt(line, NESTED)).filter(Boolean)

describe('bundle patch 结构', () => {
  test('两行：宿主行 powerdsh + 预设行 preset-pdsh', () => {
    assert.equal(blocks.length, 2, `顶层项应为 2 个，实际 ${blocks.length}`)
    assert.deepEqual(allRowIds.sort(), ['powerdsh', 'preset-pdsh'])
  })

  test('宿主行还在：工具是 profile 级的，切预设不该丢工具', () => {
    const host = blocks.find((block) => rowIds(block).includes('powerdsh'))
    assert.ok(host, '找不到 powerdsh 宿主行')
    assert.ok(host.some((line) => /^ {6}name: powerdsh$/.test(line)), '宿主行要指名 powerdsh 包')
  })

  test('预设声明带 id / name / description / order / plugins', () => {
    const block = presetBlock()
    const has = (pattern) => block.some((line) => pattern.test(line))
    assert.ok(has(/^ {6}name: '@deepseek-ai\/dsh-agent-preset'$/), '预设必须由 dsh-agent-preset 声明')
    assert.ok(has(/^ {8}id: pdsh$/), 'config.id 是会话保存的预设身份')
    assert.ok(has(/^ {8}name: /), '要有显示名')
    assert.ok(has(/^ {8}description: /), '要有显示描述')
    assert.ok(has(/^ {8}order: \d+$/), '要在名单上有位置')
    assert.ok(has(/^ {8}plugins:$/), '要有 plugins 列表')
  })
})

describe('预设的插件列表', () => {
  test('每个条目都有 id 与 name（缺一个激活期就报错）', () => {
    const block = presetBlock()
    const ids = pluginIds(block)
    const names = block.filter((line) => /^ {12}name: /.test(line))
    assert.ok(ids.length >= 15, `条目太少：${ids.length}`)
    assert.equal(ids.length, names.length, `id ${ids.length} 个、name ${names.length} 个`)
  })

  test('id 不重复（重名会让 Loader 报错）', () => {
    const block = presetBlock()
    const all = [...pluginIds(block), ...nestedIds(block)]
    const dupes = all.filter((id, index) => all.indexOf(id) !== index)
    assert.deepEqual(dupes, [], `重复的 id：${dupes.join(', ')}`)
  })

  test('组是真的组：cordis:group + group: true + 嵌套列表', () => {
    const block = presetBlock()
    const groupNames = block.filter((line) => /^ {12}name: cordis:group$/.test(line))
    const groupFlags = block.filter((line) => /^ {12}group: true$/.test(line))
    assert.equal(groupNames.length, groupFlags.length, '每个 cordis:group 都要带 group: true')
    assert.ok(groupNames.length >= 2, `组太少：${groupNames.length}`)
    assert.ok(nestedIds(block).length >= 8, `组内条目太少：${nestedIds(block).length}`)
  })

  test('装的是补集：编辑/检索、待办、派发、提问、技能、交付物', () => {
    const ids = pluginIds(presetBlock())
    for (const required of [
      'persona',
      'tool-fs',
      'tool-fs-search',
      'tool-todo',
      'planning',
      'compaction',
      'delegation',
      'tool-ask-user',
      'skill-filesystem',
      'tool-skill',
      'present',
    ]) {
      assert.ok(ids.includes(required), `缺少 ${required}`)
    }
  })

  test('不挂 tool-goal：goal 工具已被替代，其指引段（tool:goal）是 scoped 层遮不掉的', () => {
    const ids = pluginIds(presetBlock())
    assert.ok(!ids.includes('tool-goal'), 'tool-goal 的 get_goal/create_goal/update_goal 已被 pdsh_ticket 替代；挂载会注入「用 create_goal」指引段，教模型用被禁工具')
    assert.ok(ids.includes('command-goal'), '保留 command-goal：/goal 是用户命令面，不注 systemPrompt 段')
  })

  test('不装第二个执行面：执行走 pdsh_run，不挂 pwsh / bash', () => {
    const ids = pluginIds(presetBlock())
    assert.ok(!ids.includes('tool-pwsh'), '不要 pwsh：pdsh_run 已经占住执行面')
    assert.ok(!ids.includes('tool-bash'), '不要 bash：同上')
    assert.match(text, /standard/, '注释要给出回退到 standard 预设的路径')
  })

  test('派发组带子智能体与 workflow（pdsh_fanout 的落点）', () => {
    const nested = nestedIds(presetBlock())
    for (const required of ['tool-subagent', 'tool-subagent-fork', 'tool-workflow']) {
      assert.ok(nested.includes(required), `派发组缺少 ${required}`)
    }
  })

  test('persona.prefix 带字面直给风格基本预设，且不含医疗标签', () => {
    const block = presetBlock()
    const at = block.findIndex((line) => /^ {14}prefix: \|-$/.test(line))
    assert.ok(at >= 0, 'persona.prefix 必须用 YAML |- 字面标量保留换行')
    const prefix = []
    for (const line of block.slice(at + 1)) {
      if (line.trim() === '') {
        prefix.push('')
        continue
      }
      if (!/^ {16}/.test(line)) break
      prefix.push(line.slice(16))
    }
    const body = prefix.join('\n')
    for (const phrase of ['字面、最短、直给', '不是对用户身体状况的判断', '不假设用户需要被照顾', '词不达意']) {
      assert.ok(body.includes(phrase), `persona 基本预设缺少「${phrase}」`)
    }
    for (const tag of ['智力障碍', '语言障碍', '自闭症']) {
      assert.ok(!body.includes(tag), `persona 不应写入医疗标签「${tag}」，会触发关怀路径`)
    }
    assert.ok(body.includes('不是附加功能'), '必须声明这不是附加功能开关')
    assert.ok(prefix.length >= 6, 'persona.prefix 应保留多行结构，不能被折成一行')
  })

  test('!!js 只出现在 config 值里，不出现在行元数据上', () => {
    // Loader 对 `!!js` 的处理分两处：行元数据（`disabled` 之类）在**行这一层**
    // 求值，config 里的在插件自己的上下文里求值。放错层级不会报错，只会静默
    // 按字面量当成字符串——所以这里按缩进卡死：必须在 config 值或列表项上。
    for (const line of lines) {
      if (!/!!js/.test(line)) continue
      assert.ok(indentOf(line) >= 12, `!!js 出现在过浅的位置（会被当行元数据）：${line.trim()}`)
      assert.ok(
        /^ {12,}\w+: !!js /.test(line) || /^ {12,}- !!js /.test(line),
        `!!js 必须是某个 config 字段的值或列表项：${line.trim()}`,
      )
    }
  })
})
