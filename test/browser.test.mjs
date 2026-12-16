import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BROWSER_CANDIDATES,
  DEFAULT_CDP_PORT,
  activateTarget,
  evaluateExpression,
  findBrowserExecutable,
  launchWorkstation,
  listTargets,
  pickTarget,
  runBrowser,
  truncateResult,
} from '../host/browser.js'

const TARGETS = [
  { id: 'A1', type: 'page', title: '首页', url: 'http://example.com/', webSocketDebuggerUrl: 'ws://cdp/A1' },
  { id: 'B2', type: 'page', title: '后台', url: 'http://admin.local/panel', webSocketDebuggerUrl: 'ws://cdp/B2' },
  { id: 'EO', type: 'other', title: ' DevTools', url: '', webSocketDebuggerUrl: 'ws://cdp/EO' },
]

function fakeFetch(rows = TARGETS) {
  return async (url) => ({
    ok: true,
    status: 200,
    json: async () => rows,
    text: async () => 'activated',
    url,
  })
}

/** 假 WebSocket：socket.send 收到命令后按 id 回一条结果。 */
class FakeWs {
  static instances = []
  constructor(url) {
    this.url = url
    this.sent = []
    FakeWs.instances.push(this)
    setTimeout(() => this.onopen?.(), 0)
  }
  send(raw) {
    const msg = JSON.parse(raw)
    this.sent.push(msg)
    setTimeout(() => {
      this.onmessage?.({
        data: JSON.stringify({
          id: msg.id,
          result: { result: { type: 'string', value: `eval@${this.url}:${msg.method}` } },
        }),
      })
    }, 0)
  }
  close() {
    this.onclose?.()
  }
}

test('truncateResult 超限标出截断，并保留总量', () => {
  assert.deepEqual(truncateResult('abc', 10), { text: 'abc', truncated: false, total: 3 })
  const cut = truncateResult('abcdef', 3)
  assert.equal(cut.text, 'abc')
  assert.equal(cut.truncated, true)
  assert.equal(cut.total, 6)
})

test('listTargets 从 /json/list 拿标签页，丢掉没有 ws 地址的条目', async () => {
  const listed = await listTargets({ fetchImpl: fakeFetch() })
  assert.equal(listed.ok, true)
  assert.equal(listed.targets.length, 3)
  assert.equal(listed.targets[0].id, 'A1')
})

test('listTargets 连不上时如实报错，不抛异常', async () => {
  const listed = await listTargets({ fetchImpl: async () => { throw new Error('ECONNREFUSED') } })
  assert.equal(listed.ok, false)
  assert.match(listed.error, /ECONNREFUSED/)
})

test('pickTarget 支持省略 / id / url 子串 / title 子串', () => {
  assert.equal(pickTarget(TARGETS, undefined).id, 'A1')
  assert.equal(pickTarget(TARGETS, 'B2').id, 'B2')
  assert.equal(pickTarget(TARGETS, 'admin.local').id, 'B2')
  assert.equal(pickTarget(TARGETS, '后台').id, 'B2')
  assert.equal(pickTarget(TARGETS, '不存在'), null)
})

test('evaluateExpression 用 Runtime.evaluate 取回字符串值', async () => {
  FakeWs.instances = []
  const got = await evaluateExpression('ws://cdp/A1', 'document.title', { WebSocketImpl: FakeWs })
  assert.equal(got.ok, true)
  assert.match(got.value, /eval@ws:\/\/cdp\/A1:Runtime.evaluate/)
  assert.equal(FakeWs.instances[0].sent[0].method, 'Runtime.evaluate')
  assert.equal(FakeWs.instances[0].sent[0].params.returnByValue, true)
  assert.equal(FakeWs.instances[0].sent[0].params.awaitPromise, true)
})

test('evaluateExpression 空表达式直接报错，不建连接', async () => {
  FakeWs.instances = []
  const got = await evaluateExpression('ws://cdp/A1', '   ', { WebSocketImpl: FakeWs })
  assert.equal(got.ok, false)
  assert.match(got.error, /为空/)
  assert.equal(FakeWs.instances.length, 0)
})

test('runBrowser.list 输出纯文本，列全标签页', async () => {
  const text = await runBrowser({ action: 'list' }, { fetchImpl: fakeFetch() })
  assert.match(text, /^browser ok ·/)
  assert.match(text, /A1 · page · 首页/)
  assert.match(text, /3 个标签页/)
})

test('runBrowser.eval 走完发现→挑目标→WebSocket→取回', async () => {
  FakeWs.instances = []
  const text = await runBrowser({ action: 'eval', target: 'B2', expression: '1+1' }, { fetchImpl: fakeFetch(), WebSocketImpl: FakeWs })
  assert.match(text, /^browser ok ·/)
  assert.match(text, /--- result ---/)
  assert.match(text, /eval@ws:\/\/cdp\/B2/)
})

test('runBrowser.eval 目标不存在时说人话', async () => {
  const text = await runBrowser({ action: 'eval', target: '不存在', expression: '1' }, { fetchImpl: fakeFetch() })
  assert.match(text, /^browser fail ·/)
  assert.match(text, /没找到目标页/)
})

test('runBrowser.activate 是抢占：缺 userApproved 拒绝，带了才走 HTTP 端点置前', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return { ok: true, status: 200, json: async () => TARGETS, text: async () => 'ok' }
  }
  const denied = await runBrowser({ action: 'activate', target: 'B2' }, { fetchImpl })
  assert.match(denied, /browser fail/)
  assert.match(denied, /userApproved/)
  assert.ok(!calls.some((url) => url.includes('/json/activate/')), '未请示不得置前')

  const text = await runBrowser({ action: 'activate', target: 'B2', userApproved: true }, { fetchImpl })
  assert.match(text, /已置前/)
  assert.ok(calls.some((url) => url.includes(`/json/activate/B2`)))
  assert.match(text, /admin.local\/panel/)
})

test('activateTarget 明确拒绝空目标', async () => {
  const got = await activateTarget(null, { fetchImpl: fakeFetch() })
  assert.equal(got.ok, false)
  assert.match(got.error, /没有可激活的目标/)
})

test('默认 CDP 端口是 9222', () => {
  assert.equal(DEFAULT_CDP_PORT, 9222)
})

test('findBrowserExecutable 在候选里找第一个存在的文件', () => {
  const hit = findBrowserExecutable({
    statImpl: (p) => {
      if (p === BROWSER_CANDIDATES[1]) return { isFile: () => true }
      throw new Error('ENOENT')
    },
  })
  assert.equal(hit, BROWSER_CANDIDATES[1])
  const none = findBrowserExecutable({ statImpl: () => { throw new Error('ENOENT') }, pathNames: [] })
  assert.equal(none, null)
})

test('findBrowserExecutable 认得 Linux 路径', () => {
  const linux = '/usr/bin/microsoft-edge'
  assert.ok(BROWSER_CANDIDATES.includes(linux))
  const hit = findBrowserExecutable({
    statImpl: (p) => (p === linux ? { isFile: () => true } : (() => { throw new Error('ENOENT') })()),
    pathNames: [],
  })
  assert.equal(hit, linux)
})

test('findBrowserExecutable 候选都没中时沿 PATH 兜底', () => {
  const hit = findBrowserExecutable({
    statImpl: () => { throw new Error('ENOENT') },
    resolvePathImpl: (name) => (name === 'chromium' ? '/opt/flatpak/chromium' : null),
  })
  assert.equal(hit, '/opt/flatpak/chromium')
})

test('launchWorkstation 端口已就绪就复用，不起第二个进程', async () => {
  let spawned = false
  const got = await launchWorkstation(
    { port: 9222, profileDir: 'C:/profile', exe: 'C:/fake/msedge.exe' },
    {
      fetchImpl: fakeFetch(),
      spawnImpl: () => { spawned = true; throw new Error('不该 spawn') },
    },
  )
  assert.equal(got.ok, true)
  assert.equal(got.alreadyRunning, true)
  assert.equal(spawned, false)
})

test('launchWorkstation 起独立实例：带 --user-data-dir 与 --remote-debugging-port', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    // 第一次探活失败（没在跑），之后成功（新实例就绪）
    if (calls === 1) throw new Error('ECONNREFUSED')
    return { ok: true, status: 200, json: async () => TARGETS, text: async () => 'ok' }
  }
  const launchedArgs = []
  const got = await launchWorkstation(
    { port: 9333, profileDir: 'C:/pdsh/profile', exe: 'C:/fake/msedge.exe', timeoutMs: 3000 },
    {
      fetchImpl,
      spawnImpl: (exe, args) => { launchedArgs.push({ exe, args }); return { unref() {} } },
      sleepImpl: async () => {},
    },
  )
  assert.equal(got.ok, true)
  assert.equal(got.alreadyRunning, false)
  assert.equal(launchedArgs.length, 1)
  assert.equal(launchedArgs[0].exe, 'C:/fake/msedge.exe')
  assert.ok(launchedArgs[0].args.includes('--remote-debugging-port=9333'))
  assert.ok(launchedArgs[0].args.includes('--user-data-dir=C:/pdsh/profile'))
})

test('launchWorkstation 没 exe 也没探到浏览器时说人话', async () => {
  const got = await launchWorkstation(
    { port: 9222, profileDir: 'C:/profile' },
    {
      fetchImpl: async () => { throw new Error('ECONNREFUSED') },
      statImpl: () => { throw new Error('ENOENT') },
      resolvePathImpl: () => null,
    },
  )
  assert.equal(got.ok, false)
  assert.match(got.error, /没找到 Chrome\/Edge/)
})

test('runBrowser.list 连不上时给出自救指引', async () => {
  const text = await runBrowser({ action: 'list' }, { fetchImpl: async () => { throw new Error('ECONNREFUSED') } })
  assert.match(text, /^browser fail/)
  assert.match(text, /action:'launch'/)
})

test('runBrowser.launch 输出工位与标签页', async () => {
  const text = await runBrowser(
    { action: 'launch', port: 9333, profileDir: 'C:/profile', exe: 'C:/fake/msedge.exe' },
    {
      fetchImpl: fakeFetch(),
      spawnImpl: () => ({ unref() {} }),
    },
  )
  assert.match(text, /^browser ok/)
  assert.match(text, /工位/)
  assert.match(text, /A1 · page · 首页/)
})
