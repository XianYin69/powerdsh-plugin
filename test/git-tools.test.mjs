import test, { describe } from 'node:test'
import assert from 'node:assert/strict'

import { runGitAction } from '../host/git-tools.js'
import { MEMORY_BRANCH } from '../host/core.js'
import { resetResearchCache } from '../host/research.js'
import { runSearch } from '../host/search-tools.js'

// 注入式 runner：记录每次调用的 argv，不真起 git。
function fakeRunner(replies = {}) {
  const calls = []
  const run = async (cwd, ...argv) => {
    calls.push({ cwd, argv })
    const key = argv.join(' ')
    const reply = Object.entries(replies).find(([pattern]) => key.includes(pattern))?.[1]
    return reply ?? { ok: true, code: 0, stdout: '', stderr: '' }
  }
  return { run, calls }
}

describe('runGitAction', () => {
  test('status 走 syncStatus，不改仓库', async () => {
    const { run, calls } = fakeRunner({
      'rev-parse --short HEAD': { ok: true, stdout: 'abc123\n' },
      '@{u}': { ok: false, stdout: '' },
    })
    const result = await runGitAction('/repo', { action: 'status' }, { run })
    assert.equal(result.ok, true)
    assert.equal(result.before.head, 'abc123')
    assert.equal(result.before.reason, 'no-upstream')
    assert.ok(calls.every((call) => ['rev-parse', 'rev-list'].includes(call.argv[0])))
  })

  test('push 带 before/after 状态，attempts 透传', async () => {
    const { run } = fakeRunner({
      'push origin HEAD': { ok: true, stdout: 'done' },
      '@{u}': { ok: false },
    })
    const result = await runGitAction('/repo', { action: 'push', attempts: 1 }, { run })
    assert.equal(result.ok, true)
    assert.equal(result.pushed.attempts, 1)
    assert.ok(result.before && result.after)
  })

  test('pull 用 --ff-only，记忆分支直接拒', async () => {
    const okRunner = fakeRunner({ 'rev-parse --abbrev-ref HEAD': { ok: true, stdout: 'main\n' } })
    const result = await runGitAction('/repo', { action: 'pull' }, { run: okRunner.run })
    assert.equal(result.ok, true)
    assert.deepEqual(okRunner.calls.find((c) => c.argv[0] === 'pull').argv, ['pull', '--ff-only'])

    const memRunner = fakeRunner({ 'rev-parse --abbrev-ref HEAD': { ok: true, stdout: `${MEMORY_BRANCH}\n` } })
    const refused = await runGitAction('/repo', { action: 'pull' }, { run: memRunner.run })
    assert.equal(refused.refused, true)
    assert.ok(!memRunner.calls.some((c) => c.argv[0] === 'pull'))
  })

  test('fetch 用 --all，log 夹到 1..100 并可限路径', async () => {
    const { run, calls } = fakeRunner()
    await runGitAction('/repo', { action: 'fetch' }, { run })
    assert.deepEqual(calls.at(-1).argv, ['fetch', '--all'])
    await runGitAction('/repo', { action: 'log', n: 500, path: 'host/surface.js' }, { run })
    assert.deepEqual(calls.at(-1).argv, ['log', '--oneline', '--decorate', '-100', '--', 'host/surface.js'])
  })

  test('diff 的 staged/stat/path 与 commit 的 add 都透传', async () => {
    const { run, calls } = fakeRunner()
    await runGitAction('/repo', { action: 'diff', staged: true, stat: true, path: 'a.js' }, { run })
    assert.deepEqual(calls.at(-1).argv, ['diff', '--cached', '--stat', '--', 'a.js'])
    await runGitAction('/repo', { action: 'commit', message: 'msg', add: ['a.js', 'b.js'] }, { run })
    assert.deepEqual(calls.at(-2).argv, ['add', '--', 'a.js', 'b.js'])
    assert.deepEqual(calls.at(-1).argv, ['commit', '-m', 'msg'])
    const missing = await runGitAction('/repo', { action: 'commit' }, { run })
    assert.equal(missing.ok, false)
  })

  test('未知 action 明确报错并列出可选值', async () => {
    const { run } = fakeRunner()
    const result = await runGitAction('/repo', { action: 'rebase' }, { run })
    assert.equal(result.ok, false)
    assert.ok(result.actions.includes('commit'))
  })
})

describe('pdsh_search', () => {
  test('scope 白名单与缺 q 校验', async () => {
    const bad = await runSearch({ scope: 'npm', q: 'x' }, { fetchImpl: async () => ({ ok: true }) })
    assert.equal(bad.ok, false)
    assert.deepEqual(bad.scopes, ['github', 'web', 'academic'])
    const noQ = await runSearch({ scope: 'academic' }, { fetchImpl: async () => ({ ok: true }) })
    assert.equal(noQ.ok, false)
  })

  test('github code 无 token 直接拒，repos 无需 token 且参数正确', async () => {
    const calls = []
    const fetchImpl = async (url, opts) => {
      calls.push({ url, opts })
      return { ok: true, status: 200, text: () => JSON.stringify({ total_count: 1, items: [{ full_name: 'a/b', html_url: 'https://github.com/a/b', description: 'd' }] }) }
    }
    const denied = await runSearch({ scope: 'github', type: 'code', q: 'x' }, { fetchImpl, config: {} })
    assert.equal(denied.ok, false)
    assert.match(denied.reason, /GITHUB_TOKEN/)
    const ok = await runSearch({ scope: 'github', q: 'x', limit: 3, sort: 'stars' }, { fetchImpl, config: {} })
    assert.equal(ok.ok, true)
    assert.equal(ok.items[0].name, 'a/b')
    assert.match(calls.at(-1).url, /search\/repositories\?q=x&per_page=3&sort=stars/)
    assert.ok(!calls.at(-1).opts.headers.authorization)
  })

  test('github token 从 config 读并作为 Bearer 发送', async () => {
    let seen
    const fetchImpl = async (_url, opts) => {
      seen = opts
      return { ok: true, status: 200, text: () => JSON.stringify({ total_count: 0, items: [] }) }
    }
    await runSearch({ scope: 'github', type: 'code', q: 'x' }, { fetchImpl, config: { githubToken: 'secret' } })
    assert.equal(seen.headers.authorization, 'Bearer secret')
  })

  test('academic crossref 精简出 DOI/年份/作者，limit 夹到 1..100', async () => {
    let url
    const fetchImpl = async (u) => {
      url = u
      return {
        ok: true,
        status: 200,
        text: () => JSON.stringify({ message: { 'total-results': 99, items: [{ DOI: '10.1/x', title: ['T'], URL: 'https://doi.org/10.1/x', published: { 'date-parts': [[2020]] }, author: [{ given: 'A', family: 'B' }], 'is-referenced-by-count': 7 }] } }),
      }
    }
    const result = await runSearch({ scope: 'academic', q: 'x', limit: 500, year: 2020 }, { fetchImpl, config: {} })
    assert.equal(result.ok, true)
    assert.equal(result.provider, 'crossref')
    assert.equal(result.total, 99)
    assert.deepEqual(result.items[0], {
      title: 'T', url: 'https://doi.org/10.1/x', doi: '10.1/x', year: 2020,
      authors: ['A B'], citations: 7, type: undefined, abstract: '',
    })
    assert.match(url, /rows=100/)
    assert.match(url, /from-pub-date:2020-01-01/)
  })

  test('academic arxiv 免 key，Atom 转精简 JSON', async () => {
    let url
    const atom = `<?xml version="1.0"?><feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom"><opensearch:totalResults>1</opensearch:totalResults><entry><id>http://arxiv.org/abs/2401.00001</id><title>  Paper   Title </title><summary>Abstract text</summary><published>2024-01-02T00:00:00Z</published><author><name>Alice</name></author><author><name>Bob</name></author><arxiv:doi>10.1/x</arxiv:doi></entry></feed>`
    const fetchImpl = async (u) => {
      url = u
      return { ok: true, status: 200, text: () => atom, headers: { get: () => 'application/atom+xml' } }
    }
    const result = await runSearch({ scope: 'academic', provider: 'arxiv', q: 'test' }, { fetchImpl, config: {} })
    assert.equal(result.ok, true)
    assert.equal(result.provider, 'arxiv')
    assert.equal(result.total, 1)
    assert.equal(result.items[0].arxiv, '2401.00001')
    assert.equal(result.items[0].doi, '10.1/x')
    assert.equal(result.items[0].year, 2024)
    assert.deepEqual(result.items[0].authors, ['Alice', 'Bob'])
    assert.match(url, /export\.arxiv\.org\/api\/query/)
    assert.match(url, /search_query=test/)
  })

  test('academic semanticscholar 429 给换 provider 提示，key 从 config 读', async () => {
    const fetchImpl = async () => ({ ok: false, status: 429, text: () => JSON.stringify({ message: 'Too Many Requests' }) })
    const result = await runSearch({ scope: 'academic', provider: 'semanticscholar', q: 'x' }, { fetchImpl, config: {} })
    assert.equal(result.ok, false)
    assert.match(result.hint, /crossref/)
  })

  test('web 无 key 走原生搜索（360/Bing），高级语法原样透传', async () => {
    resetResearchCache()
    const queried = []
    const fetchImpl = async (url) => {
      queried.push(url)
      if (url.includes('so.com')) {
        return { ok: true, text: () => '<li class="res-list"><h3 class="res-title"><a href="https://example.com/a">Title A</a></h3><p class="res-desc">snippet</p><cite>example.com</cite></li>' }
      }
      return { ok: true, text: () => '' }
    }
    const result = await runSearch({ scope: 'web', q: 'site:example.com "exact phrase" -junk' }, { fetchImpl, config: {} })
    assert.equal(result.ok, true)
    assert.equal(result.provider, 'so360')
    assert.equal(result.items[0].url, 'https://example.com/a')
    assert.ok(queried[0].includes(encodeURIComponent('site:example.com "exact phrase" -junk')))
  })

  test('web 配 Brave key 走 Brave API', async () => {
    const fetchImpl = async (url, opts) => {
      assert.match(url, /api\.search\.brave\.com/)
      assert.equal(opts.headers['x-subscription-token'], 'brave-secret')
      return { ok: true, status: 200, text: () => JSON.stringify({ web: { results: [{ title: 'T', url: 'https://x.y', description: 'D' }] } }) }
    }
    const result = await runSearch({ scope: 'web', q: 'x' }, { fetchImpl, config: { braveSearchKey: 'brave-secret' } })
    assert.equal(result.provider, 'brave')
    assert.equal(result.items[0].title, 'T')
  })
})
