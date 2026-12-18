/**
 * pdsh_find 离线查找：按名 / 按目录 / 按内容，流式、跳过依赖目录、上限生效。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

import { findInRoot } from '../host/find.js'
import { cleanupAll, makeRepo, tmpDir } from './helpers.mjs'

describe('findInRoot', () => {
  test('按文件名正则查找，返回项目内相对路径', async () => {
    const { root } = await makeRepo({ name: 'find-name' })
    await fs.mkdir(path.join(root, 'src'), { recursive: true })
    await fs.writeFile(path.join(root, 'src', 'alpha.js'), 'export const a = 1\n', 'utf8')
    await fs.writeFile(path.join(root, 'src', 'beta.txt'), 'hello\n', 'utf8')
    const result = await findInRoot(root, { name: 'alpha\\.js$', type: 'file' })
    assert.equal(result.ok, true)
    assert.deepEqual(result.results.map((item) => item.path), ['src/alpha.js'])
  })

  test('按目录名查找 type=dir', async () => {
    const { root } = await makeRepo({ name: 'find-dir' })
    await fs.mkdir(path.join(root, 'src', 'nested'), { recursive: true })
    const result = await findInRoot(root, { name: '^nested$', type: 'dir' })
    assert.equal(result.ok, true)
    assert.deepEqual(result.results.map((item) => item.path), ['src/nested'])
  })

  test('按内容查找带行号，且跳过 node_modules/.git', async () => {
    const { root } = await makeRepo({ name: 'find-content' })
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true })
    await fs.writeFile(path.join(root, 'app.js'), 'const marker = 1\n', 'utf8')
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'x.js'), 'marker in dep\n', 'utf8')
    const result = await findInRoot(root, { content: 'marker', type: 'file' })
    assert.equal(result.ok, true)
    // 依赖目录里的命中被跳过；每条命中都带 content 行号
    assert.deepEqual(result.results.map((item) => item.path), ['app.js'])
    assert.equal(result.results[0].content[0].line, 1)
    assert.match(result.results[0].content[0].text, /marker/)
  })

  test('literal 模式按子串匹配（正则元字符当字面量）', async () => {
    const { root } = await makeRepo({ name: 'find-literal' })
    await fs.writeFile(path.join(root, 'a.txt'), 'a+b = 2\n', 'utf8')
    await fs.writeFile(path.join(root, 'b.txt'), 'ab = 3\n', 'utf8')
    const result = await findInRoot(root, { content: 'a+b', match: 'literal', type: 'file' })
    assert.deepEqual(result.results.map((item) => item.path), ['a.txt'])
  })

  test('maxResults 截断时带 truncated 标记，且 name/content 二者至少要给一个', async () => {
    const { root } = await makeRepo({ name: 'find-cap' })
    for (const name of ['a.js', 'b.js', 'c.js']) await fs.writeFile(path.join(root, name), 'x\n', 'utf8')
    const capped = await findInRoot(root, { name: '\\.js$', type: 'file', maxResults: 2 })
    assert.equal(capped.count, 2)
    assert.equal(capped.truncated, true)
    const invalid = await findInRoot(root, {})
    assert.equal(invalid.ok, false)
  })
})
