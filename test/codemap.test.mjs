import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  buildCodeMap,
  codeMapPath,
  outlineOf,
  renderOutline,
  sliceFile,
  walkCode,
} from '../host/codemap.js'

async function makeRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-codemap-'))
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  await fs.mkdir(path.join(root, 'node_modules', 'dep'), { recursive: true })
  await fs.writeFile(
    path.join(root, 'src', 'app.js'),
    [
      'export function alpha(x) {',
      '  return x + 1',
      '}',
      '',
      'export const beta = async (y) => {',
      '  return y * 2',
      '}',
      '',
      'export class Gamma {',
      '  run() { return 1 }',
      '}',
      '',
      'function helper() {',
      '  return 42',
      '}',
    ].join('\n'),
  )
  await fs.writeFile(path.join(root, 'src', 'tool.py'), 'def work(a):\n    return a\n\nclass Thing:\n    pass\n')
  await fs.writeFile(path.join(root, 'node_modules', 'dep', 'index.js'), 'export function hidden() {}\n')
  await fs.writeFile(path.join(root, 'notes.txt'), 'not code\n')
  return root
}

test('walkCode skips dependency dirs and non-code files', async () => {
  const root = await makeRepo()
  const files = await walkCode(root)
  const rels = files.map((f) => f.rel).sort()
  assert.deepEqual(rels, ['src/app.js', 'src/tool.py'])
})

test('outlineOf finds top-level symbols in JS and Python', async () => {
  const js = outlineOf('export function alpha() {}\nexport class Gamma {}\nexport const beta = (x) => x\nfunction helper() {}\n  indented() {}\n')
  assert.deepEqual(js.map((s) => s.name), ['alpha', 'Gamma', 'beta', 'helper'])
  const py = outlineOf('def work(a):\n    pass\nclass Thing:\n    pass\n')
  assert.deepEqual(py.map((s) => s.kind + ':' + s.name), ['fn:work', 'class:Thing'])
})

test('renderOutline prefixes each symbol with the file and line', () => {
  const text = renderOutline('src/app.js', [{ line: 1, kind: 'fn', name: 'alpha' }])
  assert.equal(text, 'src/app.js:1 fn alpha')
})

test('buildCodeMap reports everything as changed the first time and nothing the second', async () => {
  const root = await makeRepo()
  const first = await buildCodeMap(root, { maxChars: 20000 })
  assert.equal(first.files, 2)
  assert.deepEqual(first.changed.slice().sort(), ['src/app.js', 'src/tool.py'])
  assert.match(first.text, /仓库地图：2 个文件，2 个有变化/)
  const second = await buildCodeMap(root, { maxChars: 20000, previous: first.map })
  assert.deepEqual(second.changed, [])
  assert.equal(second.unchanged, 2)
})

test('a changed file shows up in the delta and an untouched one does not', async () => {
  const root = await makeRepo()
  const first = await buildCodeMap(root, { maxChars: 20000 })
  await fs.writeFile(path.join(root, 'src', 'app.js'), 'export function alpha(x) {\n  return x + 2\n}\n')
  const second = await buildCodeMap(root, { maxChars: 20000, previous: first.map })
  assert.deepEqual(second.changed, ['src/app.js'])
  assert.equal(second.unchanged, 1)
})

test('sliceFile returns one symbol, its outline and the tokens it saved', async () => {
  const root = await makeRepo()
  const result = await sliceFile(root, 'src/app.js', { symbol: 'beta' })
  assert.equal(result.ok, true)
  assert.equal(result.totalLines, 15)
  assert.match(result.text, /beta/)
  assert.ok(result.savedTokens > 0)
  assert.ok(result.outline.some((s) => s.name === 'alpha'))
})

test('sliceFile names the symbols when the requested one is missing', async () => {
  const root = await makeRepo()
  const result = await sliceFile(root, 'src/app.js', { symbol: 'nope' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /symbol not found/)
  assert.ok(result.symbols.some((s) => s.name === 'alpha'))
})

test('the map snapshot lives outside the project under DSH_HOME', () => {
  const file = codeMapPath('C:/repo/example')
  assert.match(file.split(path.sep).join('/'), /powerdsh\/code-maps\/[0-9a-f]{16}\.json$/)
})