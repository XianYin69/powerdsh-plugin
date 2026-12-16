import test from 'node:test'
import assert from 'node:assert/strict'

import { estimateUsage, extractUsage, summarizeTokenUse, turnTokens } from '../host/tokens.js'

test('extractUsage reads real usage from events', () => {
  const usage = extractUsage([{ type: 'assistant/message', data: { usage: { input: 100, output: 50, cacheRead: 80 } } }])
  assert.equal(usage.found, true)
  assert.equal(usage.inTokens, 100)
  assert.equal(usage.outTokens, 50)
  assert.equal(usage.cachedTokens, 80)
})

test('extractUsage accepts the OpenAI-style field names too', () => {
  const usage = extractUsage([{ data: { usage: { prompt_tokens: 7, completion_tokens: 3, cached_input_tokens: 2 } } }])
  assert.deepEqual([usage.inTokens, usage.outTokens, usage.cachedTokens], [7, 3, 2])
})

test('no usage in the events means no real numbers', () => {
  const usage = extractUsage([{ type: 'user/message', data: {} }])
  assert.equal(usage.found, false)
  assert.equal(usage.estimated, false)
})

test('turnTokens falls back to estimates and says so', () => {
  const result = turnTokens({ lastAssistant: 'a'.repeat(400), ourPromptChars: 400, tools: ['read', 'edit'] })
  assert.equal(result.estimated, true)
  assert.ok(result.outTokens > 0)
  assert.equal(result.toolCalls, 2)
})

test('turnTokens prefers real usage over estimates', () => {
  const result = turnTokens({
    events: [{ data: { usage: { input: 1000, output: 200, cacheRead: 900 } } }],
    lastAssistant: 'x'.repeat(10),
  })
  assert.equal(result.estimated, false)
  assert.equal(result.inTokens, 1000)
  assert.equal(result.outTokens, 200)
})

test('reasoning tokens are picked up when the provider reports them', () => {
  const usage = extractUsage([{ data: { usage: { input: 10, output: 20, reasoning_tokens: 30 } } }])
  assert.equal(usage.reasoningTokens, 30)
  assert.equal(usage.found, true)
})

test('summarizeTokenUse reports a cache hit rate and never divides by zero', () => {
  assert.equal(summarizeTokenUse({}).cacheHitRate, null)
  // inputTokens 是 miss、cachedTokens 是 hit：分母 in+cached，不是 in。
  const summary = summarizeTokenUse({ inTokens: 100, outTokens: 20, cachedTokens: 80, toolCalls: 3, turns: 2 })
  assert.equal(summary.cacheHitRate, 80 / 180)
  assert.equal(summary.turns, 2)
  // 真实样本里 hit 可远大于 in（缓存命中那一步 in=570/hit=72832），旧口径会 clamp 到 1。
  const cached = summarizeTokenUse({ inTokens: 570, cachedTokens: 72832 })
  assert.ok(cached.cacheHitRate > 0.99 && cached.cacheHitRate <= 1)
})

test('estimateUsage stays zero when there is nothing to measure', () => {
  const usage = estimateUsage({})
  assert.equal(usage.inTokens, 0)
  assert.equal(usage.outTokens, 0)
})