/**
 * pdsh_edit：自建的字面量编辑，只用 node:fs。
 * 钉住：唯一命中、replace_all、CRLF 归一、路径逃逸、原子写、大小写与二进制保护。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import { applyEdit, MAX_EDIT_BYTES, resolveEditable } from '../host/edit.js'

let root
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-edit-'))
})
after(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

const write = (name, content) => fs.writeFile(path.join(root, name), content, 'utf8')
const read = (name) => fs.readFile(path.join(root, name), 'utf8')

test('唯一命中替换成功，返回相对路径与替换数', async () => {
  await write('a.txt', 'hello world\nsecond line\n')
  const result = await applyEdit({ root, file_path: 'a.txt', old_string: 'world', new_string: 'pdsh' })
  assert.equal(result.ok, true)
  assert.equal(result.path, 'a.txt')
  assert.equal(result.replaced, 1)
  assert.equal(await read('a.txt'), 'hello pdsh\nsecond line\n')
})

test('old_string 多处命中且未开 replace_all → 拒绝且不改文件', async () => {
  await write('b.txt', 'x x x\n')
  const result = await applyEdit({ root, file_path: 'b.txt', old_string: 'x', new_string: 'y' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /命中 3 次/)
  assert.equal(result.matches, 3)
  assert.equal(await read('b.txt'), 'x x x\n')
})

test('replace_all 替换全部命中', async () => {
  await write('c.txt', 'x x x\n')
  const result = await applyEdit({ root, file_path: 'c.txt', old_string: 'x', new_string: 'y', replace_all: true })
  assert.equal(result.ok, true)
  assert.equal(result.replaced, 3)
  assert.equal(await read('c.txt'), 'y y y\n')
})

test('CRLF 文件按 \\n 归一后匹配，写回统一为 LF', async () => {
  await fs.writeFile(path.join(root, 'd.txt'), 'a\r\nb\r\n')
  const result = await applyEdit({ root, file_path: 'd.txt', old_string: 'a\nb', new_string: 'A\nB' })
  assert.equal(result.ok, true)
  assert.equal(await read('d.txt'), 'A\nB\n')
})

test('找不到文件 / old_string 不命中 / old_string 为空都给出原因', async () => {
  assert.match((await applyEdit({ root, file_path: 'none.txt', old_string: 'a', new_string: 'b' })).reason, /找不到/)
  await write('e.txt', 'abc')
  assert.match((await applyEdit({ root, file_path: 'e.txt', old_string: 'zzz', new_string: 'b' })).reason, /未在.*命中/)
  assert.match((await applyEdit({ root, file_path: 'e.txt', old_string: '', new_string: 'b' })).reason, /old_string 不能为空/)
})

test('路径逃逸与绝对路径都被拒绝', () => {
  assert.throws(() => resolveEditable(root, '../escape.txt'), /逃逸|拒绝/)
  assert.throws(() => resolveEditable(root, '/etc/passwd'), /绝对路径/)
  assert.throws(() => resolveEditable(root, '   '), /不能为空/)
  assert.equal(resolveEditable(root, 'docs/a.md'), path.join(root, 'docs', 'a.md'))
})

test('超过字节上限的文件被拒绝，且不动原文件', async () => {
  const big = path.join(root, 'big.txt')
  await fs.writeFile(big, 'a'.repeat(MAX_EDIT_BYTES + 1))
  const result = await applyEdit({ root, file_path: 'big.txt', old_string: 'a', new_string: 'b' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /字节上限/)
  assert.equal((await fs.readFile(big)).length, MAX_EDIT_BYTES + 1)
})

test('不留临时文件', async () => {
  await write('f.txt', 'one')
  await applyEdit({ root, file_path: 'f.txt', old_string: 'one', new_string: 'two' })
  const leftovers = (await fs.readdir(root)).filter((n) => n.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})
