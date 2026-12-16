/**
 * pdsh_read：自建的 UTF-8 行段读取，只用 node:fs。
 * 钉住：行号格式、offset/limit、maxChars 截断、路径逃逸、二进制/超大拒绝、CRLF。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import { readText } from '../host/read.js'

let root
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-read-'))
})
after(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

const write = (name, content) => fs.writeFile(path.join(root, name), content, 'utf8')

test('整文件读取：行号右对齐 + \t + 原文', async () => {
  await write('a.txt', 'one\ntwo\nthree\n')
  const result = await readText({ root, file_path: 'a.txt' })
  assert.equal(result.ok, true)
  assert.equal(result.totalLines, 3)
  assert.equal(result.text, '     1\tone\n     2\ttwo\n     3\tthree')
  assert.equal(result.from, 1)
  assert.equal(result.to, 3)
})

test('offset/limit 取行段，totalLines 不受影响', async () => {
  await write('b.txt', Array.from({ length: 100 }, (_, i) => `line${i + 1}`).join('\n') + '\n')
  const result = await readText({ root, file_path: 'b.txt', offset: 98, limit: 3 })
  assert.equal(result.ok, true)
  assert.equal(result.totalLines, 100)
  assert.equal(result.from, 98)
  assert.equal(result.to, 100)
  assert.match(result.text, /line98/)
  assert.match(result.text, /line100/)
})

test('offset 越界返回空文本但不报错', async () => {
  await write('c.txt', 'only one\n')
  const result = await readText({ root, file_path: 'c.txt', offset: 50 })
  assert.equal(result.ok, true)
  assert.equal(result.text, '')
  assert.equal(result.totalLines, 1)
})

test('maxChars 截断并标注', async () => {
  await write('d.txt', Array.from({ length: 200 }, (_, i) => 'x'.repeat(40)).join('\n') + '\n')
  const result = await readText({ root, file_path: 'd.txt', maxChars: 200 })
  assert.equal(result.ok, true)
  assert.equal(result.truncated, true)
  assert.match(result.text, /已截断，原 \d+ 字符/)
})

test('CRLF 文件：行尾 \r 不进正文', async () => {
  await fs.writeFile(path.join(root, 'e.txt'), 'one\r\ntwo\r\n', 'utf8')
  const result = await readText({ root, file_path: 'e.txt' })
  assert.equal(result.ok, true)
  assert.equal(result.totalLines, 2)
  assert.equal(result.text, '     1\tone\n     2\ttwo')
})

test('二进制（NUL 字节）拒绝', async () => {
  await fs.writeFile(path.join(root, 'f.bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 1]), 'utf8')
  const result = await readText({ root, file_path: 'f.bin' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /二进制/)
})

test('找不到文件 / 路径逃逸 / 绝对路径拒绝', async () => {
  assert.equal((await readText({ root, file_path: 'nope.txt' })).ok, false)
  assert.equal((await readText({ root, file_path: '../escape.txt' })).ok, false)
  const abs = await readText({ root, file_path: path.join(root, 'a.txt') })
  assert.equal(abs.ok, false)
  assert.match(abs.reason, /拒绝绝对路径/)
})

test('空文件返回 0 行', async () => {
  await write('g.txt', '')
  const result = await readText({ root, file_path: 'g.txt' })
  assert.equal(result.ok, true)
  assert.equal(result.totalLines, 0)
  assert.equal(result.text, '')
})
