/**
 * 加载冒烟：每个 host 模块都必须能被 import 进这个进程。
 *
 * 为什么需要它：`host/junk.js` 的文档注释里写了一个通配路径（DSH_HOME 下的
 * profiles 通配目录），其中那个闭合符号提前结束了块注释，剩下的 `package`
 * 被当成代码 —— 在 ESM 严格模式下它是保留字，模块直接抛
 * `Unexpected strict mode reserved word`。一个新增文件的语法错会顺着 import
 * 链把 `doctor.js` 连同整个插件一起拖垮，宿主那边只表现为「pdsh 的工具全没了」，
 * 且不留任何日志（错误发生在宿主 import 插件的阶段）。
 *
 * 所以语法错必须在 `npm test` 这一层变红，而不是等宿主加载失败才发现。
 * 配套的注释扫描见下一个用例：同一个坑不该靠运气躲过第二次。
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/** host 下的每个 .js（按名字排序，失败信息才稳定）。 */
async function hostModules() {
  const names = await fs.readdir(path.join(root, 'host'))
  return names.filter((name) => name.endsWith('.js')).sort()
}

describe('加载冒烟', () => {
  test('host 下每个模块都能被 import', async () => {
    const names = await hostModules()
    assert.ok(names.length > 20, `host 目录读空了：${names.length} 个文件`)
    const broken = []
    for (const name of names) {
      const file = path.join(root, 'host', name)
      try {
        await import(pathToFileURL(file).href)
      } catch (error) {
        broken.push(`host/${name}: ${String(error?.message ?? error).split('\n')[0]}`)
      }
    }
    assert.deepEqual(broken, [], `这些模块加载不了：\n${broken.join('\n')}`)
  })

  test('插件入口仍然导出 name 与 apply', async () => {
    const entry = await import(pathToFileURL(path.join(root, 'index.js')).href)
    assert.equal(entry.name, 'powerdsh')
    assert.equal(typeof entry.apply, 'function')
  })
})

/**
 * 块注释提前闭合扫描。
 *
 * 判据只认一种形状：一行 trim 之后以 `*` 开头（多行注释的续行），且这一行里
 * 又出现了闭合符号 —— 在多行注释里那意味着闭合发生在行中间，后面的文字会被
 * 当成代码解析。合法的单行注释以 `/*` 开头，单独一行的闭合符号正好等于它自己，
 * 两种情况都排除，所以不会误报正则表达式里的同名字符。
 */
const CLOSE = '*' + '/'

function offenders(source) {
  const hits = []
  source.split(/\r?\n/).forEach((line, index) => {
    const text = line.trim()
    if (!text.startsWith('*')) return
    if (text.startsWith('/*')) return
    if (text === CLOSE) return
    if (text.includes(CLOSE)) hits.push({ line: index + 1, text })
  })
  return hits
}

describe('块注释不会提前闭合', () => {
  test('源码里的多行注释没被行内闭合符号截断', async () => {
    const files = [
      'index.js',
      'client.js',
      ...(await hostModules()).map((name) => `host/${name}`),
    ]
    const scriptNames = await fs.readdir(path.join(root, 'scripts')).catch(() => [])
    for (const name of scriptNames.filter((entry) => entry.endsWith('.mjs')).sort()) files.push(`scripts/${name}`)

    const broken = []
    for (const relative of files) {
      const source = await fs.readFile(path.join(root, relative), 'utf8')
      for (const hit of offenders(source)) broken.push(`${relative}:${hit.line} :: ${hit.text.slice(0, 100)}`)
    }
    assert.deepEqual(broken, [], `这些注释行会在行内提前闭合：\n${broken.join('\n')}`)
  })
})
