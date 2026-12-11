import assert from 'node:assert/strict'
import test from 'node:test'
import { callKey, createReadCache, isReadCall } from '../host/dedup.js'

test('只有纯读工具进缓存，写入永远不进', () => {
  assert.equal(isReadCall('pdsh_fetch', { url: 'x' }), true)
  assert.equal(isReadCall('ops_read_files', { files: [] }), true)
  assert.equal(isReadCall('pdsh_fetch', { url: 'x', save: true }), false)
  assert.equal(isReadCall('ops_edit_file', { path: 'x' }), false)
})

test('参数键序无关，同样的调用得到同一个键', () => {
  assert.equal(callKey('t', { a: 1, b: 2 }), callKey('t', { b: 2, a: 1 }))
  assert.notEqual(callKey('t', { a: 1 }), callKey('t', { a: 2 }))
})

test('命中返回上次结果，未命中返回 null', () => {
  const cache = createReadCache()
  assert.equal(cache.get('pdsh_fetch', { url: 'u' }), null)
  cache.set('pdsh_fetch', { url: 'u' }, 'BODY')
  assert.equal(cache.get('pdsh_fetch', { url: 'u' }), 'BODY')
  assert.equal(cache.get('pdsh_fetch', { url: 'other' }), null)
})

test('带 save 的读不写缓存', () => {
  const cache = createReadCache()
  cache.set('pdsh_fetch', { url: 'u', save: true }, 'BODY')
  assert.equal(cache.get('pdsh_fetch', { url: 'u', save: true }), null)
  assert.equal(cache.size(), 0)
})

test('超出上限时丢最旧的，reset 清空', () => {
  const cache = createReadCache({ maxEntries: 2 })
  cache.set('pdsh_fetch', { url: 'a' }, 'A')
  cache.set('pdsh_fetch', { url: 'b' }, 'B')
  cache.set('pdsh_fetch', { url: 'c' }, 'C')
  assert.equal(cache.get('pdsh_fetch', { url: 'a' }), null)
  assert.equal(cache.get('pdsh_fetch', { url: 'c' }), 'C')
  cache.reset()
  assert.equal(cache.size(), 0)
})
