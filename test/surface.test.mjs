/**
 * HTTP face (`/pdsh/api`): the client component talks to the host only through
 * these actions, so this file is the contract test for the board/settings UI.
 */
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { auxRoute, createHandler, createTools, guardDecision, makeDistill, resolveInProject, safeRelativePath, wire } from '../host/surface.js'
import { authorizeProject } from '../host/project.js'
import { MEMORY_BRANCH, readContinueQueue, writeContinueQueue } from '../host/core.js'
import { createIssue } from '../host/issue.js'
import { cleanupAll, isolateHome, makeRepo, readJsonFile } from './helpers.mjs'

let home
let handler
const ctx = { logger: { warn() {} } }

before(async () => {
  home = await isolateHome()
  handler = createHandler(ctx, {})
})
after(cleanupAll)

/** Call one action the way the GUI does. */
async function call(action, { method = 'GET', body, headers = {}, session, query = {}, handler: custom } = {}) {
  const qs = new URLSearchParams({ action, ...query })
  if (session) qs.set('session', session)
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = `/pdsh/api?${qs.toString()}`
  req.headers = { host: '127.0.0.1:5544', ...headers }
  const captured = { status: 0, headers: {}, text: '' }
  const res = {
    writeHead(status, hdrs) {
      captured.status = status
      captured.headers = hdrs ?? {}
    },
    end(text) {
      captured.text = text ?? ''
    },
  }
  await (custom ?? handler)(req, res)
  captured.json = captured.text ? JSON.parse(captured.text) : undefined
  return captured
}

describe('surface guards', () => {
  test('DSH 自带的 web_search/web_fetch 在任何模式下都被硬禁', () => {
    for (const tool of ['web_search', 'web_fetch']) {
      const denial = guardDecision(tool, null)
      assert.ok(denial && /pdsh_search/.test(denial), `${tool} 应被拒并指向 pdsh_search`)
      assert.ok(guardDecision(tool, { name: 'x', tools: [tool] }), `即使白名单含 ${tool} 也应被拒`)
    }
    assert.equal(guardDecision('pdsh_search', null), undefined)
  })

  test('cross-origin requests are refused', async () => {
    const res = await call('state', { headers: { origin: 'http://evil.example' } })
    assert.equal(res.status, 403)
    assert.match(res.json.error, /cross-origin/)
  })

  test('same-origin (or no origin) is accepted', async () => {
    assert.equal((await call('state', { headers: { origin: 'http://127.0.0.1:5544' } })).status, 200)
    assert.equal((await call('state')).status, 200)
  })

  test('an unknown action answers 404 and names it', async () => {
    const res = await call('nope.nothing')
    assert.equal(res.status, 404)
    assert.equal(res.json.ok, false)
    assert.match(res.json.error, /nope\.nothing/)
  })

  test('JSON responses are no-store', async () => {
    const res = await call('projects')
    assert.equal(res.headers['Cache-Control'], 'no-store')
    assert.match(res.headers['Content-Type'], /application\/json/)
  })
})

describe('state', () => {
  test('an empty install reports no project instead of failing', async () => {
    const res = await call('state', { session: 's-empty' })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.deepEqual(res.json.projects, [])
    assert.equal(res.json.status.ok, false)
    assert.deepEqual(res.json.status.issues, ['no-project-root'])
    assert.equal(res.json.continue, null)
    assert.deepEqual(res.json.session, { id: 's-empty', enabled: true, continueMode: 'continue' })
    assert.ok(res.json.inject && Array.isArray(res.json.inject.cacheKeys))
    // 压缩与缓存前缀记账：/state 直接可读，省了多少、前缀有没有漂，不靠猜。
    assert.ok(res.json.inject.compress && typeof res.json.inject.compress.ratio === 'number')
    assert.ok(Array.isArray(res.json.inject.sections))
    assert.ok('drift' in res.json.inject)
    assert.equal(typeof res.json.auto.fired, 'number')
  })
})

describe('authorize -> memory -> config over HTTP', () => {
  test('authorize, then state reflects the project', async () => {
    const { root } = await makeRepo({ name: 'http' })
    const authorized = await call('authorize', { method: 'POST', body: { root } })
    assert.equal(authorized.status, 200)
    assert.equal(authorized.json.ok, true)
    assert.ok(authorized.json.snapshot.commit)
    assert.equal(await readJsonFile(path.join(root, '.pdsh', 'config.json')).then((c) => c.configLayer), 2, 'seed is an overrides-only layer')

    const state = await call('state')
    assert.equal(state.json.projects.length, 1)
    assert.equal(state.json.status.authorized, true)
    assert.ok(state.json.status.git.memoryTip)
  })

  test('memory.save / memory.list / memory.get round-trip', async () => {
    const { root } = await makeRepo({ name: 'http-mem' })
    await authorizeProject(root)

    const saved = await call('memory.save', {
      method: 'POST',
      body: { root, title: '接口测试记忆', summary: '通过 HTTP 求写入', tags: ['http', 'probe'], body: '正文' },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.ok, true)
    assert.ok(saved.json.node.id)
    assert.equal(saved.json.commit.changed, true, 'saving a node snapshots .pdsh onto PowerDSH')

    const listed = await call('memory.list', { method: 'POST', body: { root } })
    assert.equal(listed.status, 200)
    assert.equal(listed.json.nodes.length, 1)
    assert.equal(listed.json.nodes[0].title, '接口测试记忆')

    const searched = await call('memory.list', { method: 'POST', body: { root, q: '测试' } })
    assert.equal(searched.json.nodes.length, 1, 'the same route serves BM25 search')
    const withSuperseded = await call('memory.list', { method: 'POST', body: { root, q: '测试', superseded: true } })
    assert.equal(withSuperseded.json.nodes.length, 1, 'superseded=true also returns retired nodes')

    const dry = await call('memory.auto-consolidate', { method: 'POST', body: { root } })
    assert.equal(dry.status, 200)
    assert.equal(dry.json.applied, false, 'dry-run by default')
    const applied = await call('memory.auto-consolidate', { method: 'POST', body: { root, apply: true } })
    assert.equal(applied.status, 200)
    assert.equal(applied.json.ok, true)
    // 只有一条节点、凑不够 minGroup：apply 也应当安全地什么都不做。
    assert.equal(applied.json.applied, false)
    assert.equal(applied.json.groups.length, 0)

    const got = await call('memory.get', { method: 'POST', body: { root, id: saved.json.node.id } })
    assert.equal(got.status, 200)
    assert.match(got.json.node.text, /正文/)

    const missing = await call('memory.get', { method: 'POST', body: { root, id: 'no-such-node' } })
    assert.equal(missing.status, 404)
  })

  test('memory.list validates its input and memory.save rejects an empty root', async () => {
    const bad = await call('memory.list', { method: 'POST', body: {} })
    assert.equal(bad.status, 400)
    assert.match(bad.json.error, /root/)
    const badSave = await call('memory.save', { method: 'POST', body: { title: 'x' } })
    assert.equal(badSave.status, 400)
  })

  test('memory.export writes one markdown file into .pdsh/exports and commits it', async () => {
    const { root } = await makeRepo({ name: 'http-export' })
    await authorizeProject(root)
    await call('memory.save', { method: 'POST', body: { root, title: '导出用节点', summary: '一句话摘要', tags: ['导出'], body: '正文' } })

    const exported = await call('memory.export', { method: 'POST', body: { root } })
    assert.equal(exported.status, 200)
    assert.equal(exported.json.ok, true)
    assert.equal(exported.json.nodes, 1)
    assert.match(exported.json.path.split(path.sep).join('/'), /^\.pdsh\/exports\/\d{4}-\d{2}-\d{2}-memory\.md$/)
    assert.ok(exported.json.bytes > 0)
    assert.equal(exported.json.commit.changed, true)

    const written = await fs.readFile(path.join(root, exported.json.path), 'utf8')
    assert.match(written, /记忆导出/)
    assert.match(written, /导出用节点/)
    assert.match(written, /一句话摘要/)

    const missing = await call('memory.export', { method: 'POST', body: {} })
    assert.equal(missing.status, 400)
  })

  test('state honours an explicit root, which is what the board switcher uses', async () => {
    const first = await makeRepo({ name: 'switch-a' })
    const second = await makeRepo({ name: 'switch-b' })
    await authorizeProject(first.root)
    await authorizeProject(second.root) // newest first in the registry

    const fallback = await call('state')
    assert.equal(fallback.json.status.root, second.root, 'no root -> the newest project')

    const explicit = await call('state', { query: { root: first.root } })
    assert.equal(explicit.json.status.root, first.root, 'an explicit root wins')
    assert.equal(explicit.json.status.authorized, true)
    assert.ok(Array.isArray(explicit.json.projects) && explicit.json.projects.length >= 2)
  })

  // The settings page writes a switch, the server dropped keys it did not know
  // (autoAuthorize was one), and the default came back after a restart.
  test('every documented knob survives a save, and unknown keys are refused', async () => {
    const { root } = await makeRepo({ name: 'http-config-all' })
    await authorizeProject(root)
    const { DEFAULT_CONFIG } = await import('../host/core.js')
    const patch = {}
    for (const [key, value] of Object.entries(DEFAULT_CONFIG)) {
      if (typeof value === 'boolean') patch[key] = !value
      else if (typeof value === 'number') patch[key] = value === 0 ? 1 : value
    }
    const saved = await call('config.save', { method: 'POST', body: { root, ...patch, nonsenseKey: 'x' } })
    assert.equal(saved.status, 200)
    assert.deepEqual(saved.json.rejected, ['nonsenseKey'], 'an unknown key is reported, not silently kept')
    assert.deepEqual(saved.json.accepted.sort(), Object.keys(patch).sort(), 'every known key was accepted')
    const reread = await readJsonFile(path.join(root, '.pdsh', 'config.json'))
    for (const key of Object.keys(patch)) assert.equal(reread[key], patch[key], `${key} persisted`)
    assert.equal(reread.nonsenseKey, undefined)
  })

  test('config.save clamps a nonsensical token cap and snapshots the change', async () => {
    const { root } = await makeRepo({ name: 'http-config' })
    await authorizeProject(root)
    const ok = await call('config.save', { method: 'POST', body: { root, injectTokenCap: 900, autoContinue: true } })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.config.injectTokenCap, 900)
    assert.equal(ok.json.config.autoContinue, true)
    assert.equal(ok.json.commit.ok, true)

    const clamped = await call('config.save', { method: 'POST', body: { root, injectTokenCap: 5 } })
    assert.equal(clamped.status, 200)
    assert.equal(clamped.json.config.injectTokenCap, 900, 'a cap below 200 is ignored, not persisted')
  })
})

describe('config layering (DEFAULT ← 全局 ← 项目)', () => {
  test('a global save reaches projects and never freezes into the project file', async () => {
    const { root } = await makeRepo({ name: 'layer-global' })
    await authorizeProject(root)
    const saved = await call('config.save', { method: 'POST', body: { root, scope: 'global', soundVolume: 0.9 } })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.scope, 'global')
    assert.equal(saved.json.config.soundVolume, 0.9)
    const globalFile = await readJsonFile(path.join(home, 'powerdsh', 'config.json'))
    assert.equal(globalFile.soundVolume, 0.9)
    // 全局保存不碰项目文件：种子文件里本来就没有这个键，也不许被固化进去
    const projectFile = await readJsonFile(path.join(root, '.pdsh', 'config.json'))
    assert.equal(projectFile.soundVolume, undefined)
    const state = await call('state', { query: { root } })
    assert.equal(state.json.status.config.soundVolume, 0.9, 'the project follows the global default')
  })

  test('an explicit project override wins over the global default', async () => {
    const { root } = await makeRepo({ name: 'layer-override' })
    await authorizeProject(root)
    await call('config.save', { method: 'POST', body: { root, scope: 'global', soundVolume: 0.9 } })
    const mine = await call('config.save', { method: 'POST', body: { root, soundVolume: 0.2 } })
    assert.equal(mine.json.scope, 'project')
    const state = await call('state', { query: { root } })
    assert.equal(state.json.status.config.soundVolume, 0.2, 'project beats global')
    const projectFile = await readJsonFile(path.join(root, '.pdsh', 'config.json'))
    assert.equal(projectFile.soundVolume, 0.2)
    assert.equal(projectFile.configLayer, 2, 'project saves mark the file as an overrides-only layer')
  })

  test('the global layer never ships enabled/autoAuthorize down to projects', async () => {
    const { root } = await makeRepo({ name: 'layer-deny' })
    await authorizeProject(root)
    const saved = await call('config.save', { method: 'POST', body: { root, scope: 'global', enabled: false, autoAuthorize: false } })
    assert.equal(saved.status, 200)
    const globalFile = await readJsonFile(path.join(home, 'powerdsh', 'config.json'))
    assert.equal(globalFile.enabled, false)
    assert.equal(globalFile.autoAuthorize, false)
    const state = await call('state', { query: { root } })
    assert.equal(state.json.status.config.enabled, true, 'enabled stays per-scope')
    assert.equal(state.json.status.config.autoAuthorize, true)
  })

  test('a legacy full-snapshot project file is read as a diff, so global defaults shine through', async () => {
    const { root } = await makeRepo({ name: 'layer-legacy' })
    await authorizeProject(root)
    await call('config.save', { method: 'POST', body: { root, scope: 'global', soundVolume: 0.9 } })
    // 把项目文件改回老脚手架形状：全量默认快照（无 configLayer 标记）
    const { DEFAULT_CONFIG } = await import('../host/core.js')
    await fs.writeFile(
      path.join(root, '.pdsh', 'config.json'),
      JSON.stringify({ ...DEFAULT_CONFIG, createdAt: '2026-01-01T00:00:00.000Z' }, null, 2),
    )
    const state = await call('state', { query: { root } })
    assert.equal(state.json.status.config.soundVolume, 0.9, 'default-valued snapshot keys do not shadow the global layer')
  })
})

describe('session switch', () => {
  test('toggling one session off persists and is reported back', async () => {
    const on = await call('session.toggle', { method: 'POST', body: { session: 'ses-x', enabled: false } })
    assert.equal(on.status, 200)
    assert.deepEqual(on.json.session, { id: 'ses-x', enabled: false })
    const prefs = await readJsonFile(path.join(home, 'powerdsh', 'sessions.json'))
    assert.equal(prefs.sessions['ses-x'].enabled, false)

    const state = await call('state', { session: 'ses-x' })
    assert.equal(state.json.session.enabled, false)
    // a different session stays on
    assert.equal((await call('state', { session: 'ses-y' })).json.session.enabled, true)

    const missing = await call('session.toggle', { method: 'POST', body: {} })
    assert.equal(missing.status, 400)
  })
})

describe('task routes', () => {
  test('task.start then task.done over HTTP lands memory on the branch', async () => {
    const { root } = await makeRepo({ name: 'http-task' })
    await authorizeProject(root)
    const started = await call('task.start', { method: 'POST', body: { root, goal: 'HTTP 建任务', worktree: false } })
    assert.equal(started.status, 200)
    assert.equal(started.json.task.id, 'task-001')

    const busy = await call('task.start', { method: 'POST', body: { root, goal: 'again' } })
    assert.equal(busy.status, 409)

    const done = await call('task.done', {
      method: 'POST',
      body: { root, summary: '收尾', nodes: [{ title: 'HTTP 节点', summary: '通过路由写' }] },
    })
    assert.equal(done.status, 200)
    assert.equal(done.json.nodes.length, 1)
    assert.equal(done.json.merge.note, 'no-task-branch')

    const missing = await call('task.done', { method: 'POST', body: { root } })
    assert.equal(missing.status, 409)
    assert.match(missing.json.reason, /no active task/)
    assert.ok(await fs.stat(path.join(root, '.pdsh', 'nodes')).then(() => true))

    const commit = await call('commit', { method: 'POST', body: { root, message: 'pdsh: manual' } })
    assert.equal(commit.status, 200)
    assert.equal(commit.json.ok, true)
    assert.ok(await gitBranchExists(root))
  })
})

// -- small utilities that keep the action calls above one-liners -------------

async function gitBranchExists(root) {
  const { git } = await import('../host/core.js')
  return (await git(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${MEMORY_BRANCH}`)).ok
}

describe('default project selection', () => {
  test('a registry entry whose directory is gone never becomes the default', async () => {
    const live = await makeRepo({ name: 'default-live' })
    await authorizeProject(live.root)
    const registryFile = path.join(home, 'powerdsh', 'projects.json')
    const registry = JSON.parse(await fs.readFile(registryFile, 'utf8'))
    // pretend the newest entry is a temp fixture that no longer exists
    const dead = { root: path.join(os.tmpdir(), 'pdsh-gone-' + Date.now(), 'dead'), title: 'dead' }
    registry.projects = [dead, ...registry.projects]
    await fs.writeFile(registryFile, JSON.stringify(registry), 'utf8')

    const state = await call('state')
    assert.equal(state.json.status.root, live.root, 'the live directory wins')
    assert.equal(state.json.status.authorized, true)
    // ...and the dead entry is still listed for the user to see/clean
    assert.ok(state.json.projects.some((project) => project.root === dead.root))
  })
})

describe('continue.grant (the decision card at the round budget)', () => {
  test('grants another round with a directive the page can deliver', async () => {
    const { root } = await makeRepo({ name: 'grant' })
    await authorizeProject(root)
    const started = await call('task.start', { method: 'POST', body: { root, goal: '跑满轮次', worktree: false } })
    assert.equal(started.status, 200)

    const more = await call('continue.grant', { method: 'POST', body: { session: 'ses-grant', root, mode: 'more' } })
    assert.equal(more.status, 200)
    assert.equal(more.json.queued, true)
    const state = await call('state', { session: 'ses-grant', query: { root } })
    assert.match(state.json.continue.text, /\[PowerDSH 续推授权\]/)

    const close = await call('continue.grant', { method: 'POST', body: { session: 'ses-grant', root, mode: 'close' } })
    assert.equal(close.status, 200)
    const after = await call('state', { session: 'ses-grant', query: { root } })
    assert.match(after.json.continue.text, /\[PowerDSH 收尾请求\]/)
    assert.match(after.json.continue.text, /pdsh_task_done/)
  })

  test('refuses without a session, without a root, or without an active task', async () => {
    const { root } = await makeRepo({ name: 'grant-bad' })
    await authorizeProject(root)
    assert.equal((await call('continue.grant', { method: 'POST', body: { root } })).status, 400)
    assert.equal((await call('continue.grant', { method: 'POST', body: { session: 's' } })).status, 400)
    // no task + mode=more -> a session-scoped directive instead of a refusal
    const sessionScoped = await call('continue.grant', { method: 'POST', body: { session: 's', root, mode: 'more' } })
    assert.equal(sessionScoped.status, 200)
    assert.equal(sessionScoped.json.task, null)
    // ...but closing without a task is still a real conflict
    const noTask = await call('continue.grant', { method: 'POST', body: { session: 's', root, mode: 'close' } })
    assert.equal(noTask.status, 409)
    assert.match(noTask.json.reason, /no active task/)
  })
})

describe('continue.mode / continue.consent (the "是否续推？" button)', () => {
  test('turning continuation off queues the finish route once, and back on withdraws it', async () => {
    const { root } = await makeRepo({ name: 'consent' })
    await authorizeProject(root)
    const started = await call('task.start', { method: 'POST', body: { root, goal: '等用户点头', worktree: false } })
    assert.equal(started.status, 200)

    const off = await call('continue.mode', { method: 'POST', body: { session: 'ses-consent', root, mode: 'close' } })
    assert.equal(off.status, 200)
    assert.equal(off.json.queued, true)
    const closed = await call('state', { session: 'ses-consent', query: { root } })
    assert.equal(closed.json.session.continueMode, 'close')
    assert.equal(closed.json.continue.kind, 'close')
    assert.equal(closed.json.continue.needConsent, false)
    assert.match(closed.json.continue.text, /\[PowerDSH 收尾请求\]/)

    // Back on: the finish directive that was never delivered must not fire later.
    const on = await call('continue.mode', { method: 'POST', body: { session: 'ses-consent', root, mode: 'continue' } })
    assert.equal(on.status, 200)
    assert.equal(on.json.queued, false)
    const back = await call('state', { session: 'ses-consent', query: { root } })
    assert.equal(back.json.session.continueMode, 'continue')
    assert.equal(back.json.continue, null)
  })

  test('continue.consent needs a session and stays harmless on an empty queue', async () => {
    assert.equal((await call('continue.consent', { method: 'POST', body: { decision: 'accept' } })).status, 400)
    const accept = await call('continue.consent', { method: 'POST', body: { session: 'ses-consent-empty', decision: 'accept' } })
    assert.equal(accept.status, 200)
    assert.equal(accept.json.decision, 'accept')
    const decline = await call('continue.consent', { method: 'POST', body: { session: 'ses-consent-empty', decision: 'decline' } })
    assert.equal(decline.status, 200)
    assert.equal(decline.json.decision, 'decline')
    assert.equal(decline.json.queued, false)
  })
})

describe('issue.answer → 决策卡答复送回会话', () => {
  test('点选答案后排一条免确认续推，把答复送回模型', async () => {
    const { root } = await makeRepo({ name: 'issue-answer-loop' })
    await authorizeProject(root)
    const made = await createIssue(root, { title: '选方案', question: 'A 还是 B？', options: ['A', 'B'] })
    assert.equal(made.ok, true)
    const id = made.issue.id

    const answered = await call('issue.answer', {
      method: 'POST',
      session: 'ses-issue-loop',
      body: { root, id, answer: 'A', option: 'A' },
    })
    assert.equal(answered.status, 200)
    assert.equal(answered.json.issue.status, 'answered')

    const state = await call('state', { session: 'ses-issue-loop', query: { root } })
    const pending = state.json.continue
    assert.ok(pending, '答复进入续推队列（state 投影）')
    assert.equal(pending.kind, 'issue-answer')
    assert.equal(pending.needConsent, false, '点卡即回答，不再要一次点头')
    assert.match(pending.text, /选方案/)
    assert.match(pending.text, /A/)
    assert.match(pending.text, /不要反问要不要蒸馏/)

    // 新鲜度：state 只投影最近 30 分钟内的 open issue，不弹历史遗留卡。
    assert.ok(Array.isArray(state.json.issues))
  })
})

describe('pdsh_distill (project memory without a task)', () => {
  test('writes a node with no active task, then rewrites it on the same title', async () => {
    const { root } = await makeRepo({ name: 'distill-tool' })
    await authorizeProject(root)
    const tool = createTools({ logger: { warn() {} } }).find((item) => item.name === 'pdsh_distill')
    assert.ok(tool, 'pdsh_distill is exposed')

    const first = JSON.parse(await tool.execute({ title: '蒸馏不必先开任务', summary: '项目级入口', body: '细节', tags: ['记忆'], root }, {}))
    assert.equal(first.ok, true)
    assert.equal(first.action, 'created')
    assert.ok(await fs.stat(first.file))

    const again = JSON.parse(await tool.execute({ title: '蒸馏不必先开任务', summary: '更新后的摘要', body: '新证据', root }, {}))
    assert.equal(again.ok, true)
    assert.equal(again.id, first.id, 'same title rewrites instead of creating a second node')
    assert.equal(again.action, 'rewrote')
  })
})

describe('pdsh_project pause/resume (the "I am done" exit)', () => {
  test('pause turns the session-scoped loop off and resume turns it back on', async () => {
    const { root } = await makeRepo({ name: 'pause' })
    await authorizeProject(root)
    const project = createTools({ logger: { warn() {} } }).find((tool) => tool.name === 'pdsh_project')

    const paused = JSON.parse(await project.execute({ action: 'pause', root }, {}))
    assert.equal(paused.ok, true)
    assert.equal(paused.autoContinueWithoutTask, false)
    assert.match(paused.note, /会话级续推已停/)

    const config = JSON.parse(await fs.readFile(path.join(root, '.pdsh', 'config.json'), 'utf8'))
    assert.equal(config.autoContinueWithoutTask, false)

    const resumed = JSON.parse(await project.execute({ action: 'resume', root }, {}))
    assert.equal(resumed.ok, true)
    assert.equal(resumed.autoContinueWithoutTask, true)
  })

  test('config.save accepts the same switch over HTTP', async () => {
    const { root } = await makeRepo({ name: 'pause-http' })
    await authorizeProject(root)
    const off = await call('config.save', { method: 'POST', body: { root, autoContinueWithoutTask: false } })
    assert.equal(off.status, 200)
    assert.equal(off.json.config.autoContinueWithoutTask, false)
  })
})

describe('path safety (downloads and saved pages)', () => {
  test('safeRelativePath drops traversal, absolute roots and query strings', () => {
    assert.equal(safeRelativePath('../../escape.txt'), 'escape.txt')
    assert.equal(safeRelativePath('a/b/c.md'), 'a/b/c.md')
    assert.equal(safeRelativePath('/abs/path.txt'), 'abs/path.txt')
    assert.equal(safeRelativePath('C:/windows/x.txt'), 'windows/x.txt')
    assert.equal(safeRelativePath('file.md?v=1#frag'), 'file.md')
    assert.equal(safeRelativePath('..'), '')
    assert.equal(safeRelativePath(''), '')
  })

  test('every write resolves under its own base directory, never the repo root', () => {
    const root = path.resolve('/tmp/pdsh-path-root')
    const downloads = resolveInProject(root, '../../escape.txt', '.pdsh/downloads')
    assert.equal(downloads, path.join(root, '.pdsh', 'downloads', 'escape.txt'))
    assert.equal(resolveInProject(root, 'x.md', '.pdsh/pages'), path.join(root, '.pdsh', 'pages', 'x.md'))

    for (const nasty of ['../../../../etc/passwd', '..', '/', '../src/index.js']) {
      const resolved = resolveInProject(root, nasty, '.pdsh/downloads')
      assert.ok(
        resolved.startsWith(path.join(root, '.pdsh', 'downloads') + path.sep),
        `${nasty} must stay in .pdsh/downloads, got ${resolved}`,
      )
    }
  })

  test('the download tool itself cannot write outside .pdsh/downloads', async () => {
    const { root } = await makeRepo({ name: 'dl' })
    const body = Buffer.from('payload-bytes')
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(body)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    try {
      const download = createTools({ logger: { warn() {} } }).find((tool) => tool.name === 'pdsh_download')
      const result = JSON.parse(await download.execute({ url: `http://127.0.0.1:${port}/f.bin`, filename: '../../escape.bin', root }, {}))
      assert.equal(result.ok, true)
      assert.equal(result.bytes, body.length)
      assert.equal(result.path.split(path.sep).join('/'), '.pdsh/downloads/escape.bin')
      assert.equal(result.absolute, path.join(root, '.pdsh', 'downloads', 'escape.bin'))
      assert.deepEqual(await fs.readdir(root).then((names) => names.filter((n) => n.endsWith('.bin'))), [])
      assert.equal(await fs.readFile(result.absolute, 'utf8'), 'payload-bytes')
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('LLM distillation wiring (fake llm, no money spent)', () => {
  const exec = { agent: { session: { requestContext: () => ({ provider: 'deepseek', model: 'v4' }) } } }
  const streamOf = (...chunks) =>
    async function* () {
      for (const chunk of chunks) yield chunk
    }

  test('turns streamed text into nodes', async () => {
    const ctx = {
      llm: {
        stream: streamOf(
          { type: 'text-delta', text: '[{"title":"甲","summary":"乙",' },
          { type: 'text-delta', text: '"tags":["丙"]}]' },
          { type: 'finish', reason: { kind: 'stop' } },
        ),
      },
    }
    const nodes = await makeDistill(ctx, exec, { distillMaxNodes: 4 })({ task: { id: 't' }, summary: 's', journal: 'j' })
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].title, '甲')
  })

  test('a non-stop finish is an error, not a silent empty result', async () => {
    const ctx = { llm: { stream: streamOf({ type: 'text-delta', text: '[]' }, { type: 'finish', reason: { kind: 'error' } }) } }
    await assert.rejects(() => makeDistill(ctx, exec, {})({ task: { id: 't' } }), /distill stopped: error/)
  })

  test('max-tokens truncation retries once with a doubled budget (task 收尾卡死根因)', async () => {
    // 第一次输出被 max-tokens 截断 → 翻倍重试一次；第二次完整返回即成功。
    const calls = []
    const stream = async function* (request) {
      calls.push(request.maxTokens)
      if (calls.length === 1) {
        // 截断：JSON 半截，解析不出节点
        yield { type: 'text-delta', text: '[{\"title\":\"甲\",\"summ' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      } else {
        yield { type: 'text-delta', text: '[{\"title\":\"甲\",\"summary\":\"乙\",\"tags\":[]}]' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    const nodes = await makeDistill({ llm: { stream } }, exec, { distillMaxNodes: 4 })({ task: { id: 't' } })
    assert.equal(nodes.length, 1)
    assert.equal(calls.length, 2)
    assert.equal(calls[1], calls[0] * 2)
  })

  test('max-tokens 两次都截断才报错', async () => {
    const stream = async function* () {
      yield { type: 'text-delta', text: '[{\"title\":\"甲\",\"summ' }
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    }
    await assert.rejects(() => makeDistill({ llm: { stream } }, exec, {})({ task: { id: 't' } }), /distill stopped: max-tokens/)
  })

  test('missing pieces fail with a reason the caller can log', async () => {
    await assert.rejects(() => makeDistill({}, exec, {})({ task: { id: 't' } }), /llm service unavailable/)
    await assert.rejects(() => makeDistill({ llm: { stream: streamOf() } }, {}, {})({ task: { id: 't' } }), /no provider\/model/)
    const empty = { llm: { stream: streamOf({ type: 'finish', reason: { kind: 'stop' } }) } }
    await assert.rejects(() => makeDistill(empty, exec, {})({ task: { id: 't' } }), /no usable nodes/)
  })

  test('auxProvider/auxModel send the plugin\'s own calls down a separate route', async () => {
    let seen
    const spy = async function* (request) {
      seen = request
      yield { type: 'text-delta', text: '[{"title":"甲","summary":"乙"}]' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const nodes = await makeDistill({ llm: { stream: spy } }, exec, { auxProvider: 'free-hub', auxModel: 'small' })({ task: { id: 't' } })
    assert.equal(nodes.length, 1)
    assert.equal(seen.provider, 'free-hub')
    assert.equal(seen.model, 'small')
    // 只填一个不算：不能半截生效，那样会拿会话的 provider 配别人的 model
    const again = await makeDistill({ llm: { stream: spy } }, exec, { auxProvider: 'free-hub' })({ task: { id: 't' } })
    assert.equal(again.length, 1)
    assert.equal(seen.provider, 'deepseek')
    assert.equal(seen.model, 'v4')
  })

  test('auxRoute only fires when both halves are filled', () => {
    assert.deepEqual(auxRoute({ auxProvider: 'p', auxModel: 'm' }), { provider: 'p', model: 'm' })
    assert.deepEqual(auxRoute({ auxProvider: ' p ', auxModel: ' m ' }), { provider: 'p', model: 'm' })
    assert.equal(auxRoute({ auxProvider: 'p', auxModel: '  ' }), null)
    assert.equal(auxRoute({ auxModel: 'm' }), null)
    assert.equal(auxRoute({}), null)
    assert.equal(auxRoute(undefined), null)
  })
})
// The board used to name the registry default while the write path resolved the
// session's workspace: two different answers for "which project is this?".
describe('state follows the session workspace, not the registry default', () => {
  test('a session living in another workspace is displayed as that workspace', async () => {
    const mine = await makeRepo({ name: 'ws-session' })
    const other = await makeRepo({ name: 'ws-default' })
    await authorizeProject(mine.root)
    await authorizeProject(other.root) // newest first in the registry

    assert.equal((await call('state')).json.status.root, other.root, 'the registry default is the other project')

    const session = { id: 'ses-wire', header: { id: 'ses-wire' }, requestContext: () => ({}) }
    const agent = { id: 'agent-wire', session }
    const disposer = () => {}
    const child = {
      logger: { info() {} },
      webServer: { register: () => disposer },
      systemPrompt: { section: () => disposer },
      agents: { list: () => [agent], get: () => undefined },
      workingDirectory: { get: () => mine.root },
      workspaceRegistry: { list: () => [{ path: mine.root, sessionIds: ['ses-wire'] }] },
      tokenMeter: { contextPressure: () => ({ pressureTokens: 1000, contextWindow: 100000 }) },
      llm: {},
      tools: { register: () => disposer },
      on: () => disposer,
      effect: (fn) => {
        const out = fn()
        return typeof out === 'function' ? out : disposer
      },
      inject: (names, callback) => callback(child),
    }
    wire(
      {
        logger: { info() {} },
        inject: (names, callback) => callback(child),
        effect: (fn) => {
          fn()
          return disposer
        },
        on: () => disposer,
      },
      {},
    )

    const scoped = await call('state', { session: 'ses-wire' })
    assert.equal(scoped.json.status.root, mine.root, 'the session workspace wins over the registry default')
    const pinned = await call('state', { session: 'ses-wire', query: { root: other.root } })
    assert.equal(pinned.json.status.root, other.root, 'an explicit root (the board switcher) still wins')

    // The plugin's own compaction backend is a backend: the board must not call
    // it "unavailable" just because the platform slot is empty.
    // the board must be able to say where the project came from and whether this
    // conversation will compact (a 15s poll used to show the process-wide value)
    assert.equal(scoped.json.scope.source, 'workspace-session')
    assert.equal(scoped.json.scope.root, mine.root)
    assert.equal(scoped.json.compact.mine.verdict, 'below-line')
    assert.equal(scoped.json.compact.mine.threshold, 0.5)
    assert.equal(scoped.json.compact.platform, false)
    assert.equal(scoped.json.compact.self, true)
    assert.equal(scoped.json.compact.available, true)
  })

  // The settings page names no session, and used to fall back to the registry's
  // first live project: switches were saved into a project the user was not in.
  // An idle conversation is not in the agent list, and the dock used to name the
  // registry default instead. DSH's own sessions layout is the durable answer.
  // The open-time compaction used to file its report under the agent's id, so
  // /state?session=<id> kept showing an older failed attempt.
  test('a compaction started at open is reported against the session id', async () => {
    const mine = await makeRepo({ name: 'ws-open-report' })
    await authorizeProject(mine.root)
    await fs.rm(path.join(home, 'powerdsh', 'session-roots.json'), { force: true })
    const session = { id: 'ses-open', header: { id: 'ses-open' }, requestContext: () => ({}) }
    const agent = { id: 'agent-other-id', session }
    const disposer = () => {}
    const llm = {
      stream: async function* () {
        yield { type: 'text-delta', text: '摘要' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const appended = []
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      ...Array.from({ length: 14 }, (_, index) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `第 ${index} 句` }] } })),
    ]
    const live = {
      id: 'ses-open',
      appended,
      header: { id: 'ses-open' },
      firstLiveSeq: 0,
      seq: events.length,
      surface: { nodes: events.map((_, index) => index) },
      snapshotEvents: (from, to) => events.map((event, seq) => ({ ...event, seq })).filter((event) => event.seq >= from && event.seq < to),
      requestContext: () => ({ provider: 'fake', model: 'fake' }),
      append(type, data, opts) {
        const event = { type, data, opts, seq: events.length + appended.length }
        appended.push(event)
        return event
      },
    }
    agent.session = live
    const listeners = {}
    const child = {
      logger: { info() {} },
      webServer: { register: () => disposer },
      systemPrompt: { section: () => disposer },
      agents: { list: () => [agent], get: (id) => (id === 'ses-open' ? agent : undefined) },
      workingDirectory: { get: () => mine.root },
      workspaceRegistry: { list: () => [{ path: mine.root, sessionIds: ['ses-open'] }] },
      tokenMeter: { contextPressure: () => ({ pressureTokens: 80000, contextWindow: 100000 }) },
      llm,
      tools: { register: () => disposer },
      on: (event, handler) => {
        listeners[event] = handler
        return disposer
      },
      effect: (fn) => {
        const out = fn()
        return typeof out === 'function' ? out : disposer
      },
      inject: (names, callback) => callback(child),
    }
    wire(
      {
        logger: { info() {} },
        inject: (names, callback) => callback(child),
        effect: (fn) => {
          fn()
          return disposer
        },
        on: (event, handler) => {
          listeners[event] = handler
          return disposer
        },
      },
      {},
    )
    listeners['agent/created']({ agent })

    let state
    for (let attempt = 0; attempt < 60; attempt += 1) {
      state = await call('state', { session: 'ses-open' })
      if (state.json.compact.last && state.json.compact.last.compaction) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.ok(appended.some((entry) => entry.type === 'compaction/end'), 'the fold ran at open')
    assert.equal(state.json.compact.last.compaction.ok, true, 'the report is filed under the session id')
  })

  test('an idle session keeps its project from the sessions layout', async () => {
    const mine = await makeRepo({ name: 'ws-idle' })
    const other = await makeRepo({ name: 'ws-idle-default' })
    await authorizeProject(mine.root)
    await authorizeProject(other.root) // registry default = other
    const idle = 'session-idle-1'
    const encoded = `--${mine.root.replace(/[^A-Za-z0-9]+/g, '-').replace(/-+$/, '')}--`
    await fs.mkdir(path.join(home, 'sessions', encoded, idle), { recursive: true })

    const state = await call('state', { session: idle })
    assert.equal(state.json.status.root, mine.root, 'the sessions layout names the project')
    assert.equal(state.json.scope.source, 'sessions-dir')
  })

  test('with no session the board opens the project that was last used', async () => {
    const mine = await makeRepo({ name: 'ws-last' })
    const other = await makeRepo({ name: 'ws-first' })
    await authorizeProject(mine.root)
    await authorizeProject(other.root) // registry default = other
    // other cases in this file already remembered sessions; start from a blank map
    await fs.rm(path.join(home, 'powerdsh', 'session-roots.json'), { force: true })
    assert.equal((await call('state')).json.scope.source, 'registry-default', 'nothing remembered yet')

    const session = { id: 'ses-last', header: { id: 'ses-last' }, requestContext: () => ({}) }
    const agent = { id: 'agent-last', session }
    const disposer = () => {}
    const child = {
      logger: { info() {} },
      webServer: { register: () => disposer },
      systemPrompt: { section: () => disposer },
      agents: { list: () => [agent], get: () => undefined },
      workingDirectory: { get: () => mine.root },
      workspaceRegistry: { list: () => [{ path: mine.root, sessionIds: ['ses-last'] }] },
      tokenMeter: { contextPressure: () => ({ pressureTokens: 1000, contextWindow: 100000 }) },
      llm: {},
      tools: { register: () => disposer },
      on: () => disposer,
      effect: (fn) => {
        const out = fn()
        return typeof out === 'function' ? out : disposer
      },
      inject: (names, callback) => callback(child),
    }
    wire(
      {
        logger: { info() {} },
        inject: (names, callback) => callback(child),
        effect: (fn) => {
          fn()
          return disposer
        },
        on: () => disposer,
      },
      {},
    )

    assert.equal((await call('state', { session: 'ses-last' })).json.status.root, mine.root)
    // remembering is fire-and-forget: give it a moment, like the real board does
    let remembered
    for (let attempt = 0; attempt < 40 && !remembered; attempt += 1) {
      remembered = await readJsonFile(path.join(home, 'powerdsh', 'session-roots.json')).catch(() => null)
      if (!remembered) await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(remembered && remembered.sessions['ses-last'], 'the resolution is persisted for idle sessions')

    const board = await call('state')
    assert.equal(board.json.status.root, mine.root, 'the board follows the project that was last used')
    assert.equal(board.json.scope.source, 'last-session')
  })

  test('a write that names only the session lands in the session project', async () => {
    const mine = await makeRepo({ name: 'ws-write' })
    const other = await makeRepo({ name: 'ws-default-write' })
    await authorizeProject(mine.root)
    await authorizeProject(other.root) // the registry default is the other one

    const session = { id: 'ses-write', header: { id: 'ses-write' }, requestContext: () => ({}) }
    const agent = { id: 'agent-write', session }
    const disposer = () => {}
    const child = {
      logger: { info() {} },
      webServer: { register: () => disposer },
      systemPrompt: { section: () => disposer },
      agents: { list: () => [agent], get: () => undefined },
      workingDirectory: { get: () => mine.root },
      workspaceRegistry: { list: () => [{ path: mine.root, sessionIds: ['ses-write'] }] },
      tokenMeter: { contextPressure: () => ({ pressureTokens: 1000, contextWindow: 100000 }) },
      llm: {},
      tools: { register: () => disposer },
      on: () => disposer,
      effect: (fn) => {
        const out = fn()
        return typeof out === 'function' ? out : disposer
      },
      inject: (names, callback) => callback(child),
    }
    wire(
      {
        logger: { info() {} },
        inject: (names, callback) => callback(child),
        effect: (fn) => {
          fn()
          return disposer
        },
        on: () => disposer,
      },
      {},
    )

    const saved = await call('config.save', { method: 'POST', body: { session: 'ses-write', injectTokenCap: 1234 } })
    assert.equal(saved.status, 200, 'a session-only write must not be refused')
    const written = await readJsonFile(path.join(mine.root, '.pdsh', 'config.json'))
    assert.equal(written.injectTokenCap, 1234, 'the write lands in the session project')
    const untouched = await readJsonFile(path.join(other.root, '.pdsh', 'config.json'))
    assert.notEqual(untouched.injectTokenCap, 1234, 'the registry default is untouched')
  })
})

describe('continue queue survives a restart (关页面 / 重启宿主接回)', () => {
  test('a stale directive for the live task comes back as 续推待确认, never silently delivered', async () => {
    const { root } = await makeRepo({ name: 'resume-queue' })
    await authorizeProject(root)
    const started = await call('task.start', { method: 'POST', body: { root, goal: '关页面也要接上', worktree: false } })
    assert.equal(started.status, 200)
    const session = 'ses-resume-' + Date.now()
    const old = Date.now() - 3 * 60 * 1000 // 页面关了 3 分钟：早过了 2 分钟的投递窗口
    await writeContinueQueue({
      [session]: {
        text: '[PowerDSH 自动续推 1/8] 接着做',
        taskId: started.json.task.id,
        round: 1,
        kind: 'continue',
        needConsent: false,
        at: old,
        issuedAt: old,
      },
    })
    // 重启：内存态全空，只有盘上那一条。新建 handler 就等于新起一个宿主。
    const state = await call('state', { session, query: { root }, handler: createHandler(ctx, {}) })
    assert.equal(state.status, 200)
    assert.ok(state.json.continue, '重启后指令必须还在，不能关页面就丢')
    assert.equal(state.json.continue.text, '[PowerDSH 自动续推 1/8] 接着做')
    assert.equal(state.json.continue.needConsent, true, '陈旧指令不能偷偷投递，要人点头')
    assert.equal(state.json.continue.stale, true, '要标出这是接回来的')
    assert.equal(state.json.queue.fresh, false)
    const onDisk = await readContinueQueue()
    assert.equal(onDisk[session].issuedAt, old, '刷新的是 at，最大保留期仍按 issuedAt 算')
    assert.ok(onDisk[session].at > old, '接回来的一刻就写回盘上，下次重启还认得出')
  })

  test('a directive whose task is gone is dropped, not delivered', async () => {
    const { root } = await makeRepo({ name: 'resume-gone' })
    await authorizeProject(root)
    const session = 'ses-gone-' + Date.now()
    const now = Date.now()
    await writeContinueQueue({
      [session]: { text: '[PowerDSH 自动续推 2/8] 幽灵任务', taskId: 'task-999', round: 2, kind: 'continue', at: now, issuedAt: now },
    })
    const state = await call('state', { session, query: { root }, handler: createHandler(ctx, {}) })
    assert.equal(state.json.continue, null, '任务已经没了，指令不能对着空气投递')
  })
})

describe('sound.events (提示音增量通道)', () => {
  test('config.save accepts the sound keys into the whitelist and state echoes them', async () => {
    const { root } = await makeRepo({ name: 'sound-config' })
    await authorizeProject(root)
    const saved = await call('config.save', { method: 'POST', body: { root, soundEnabled: false, soundPreset: 'bell', soundVolume: 0.8 } })
    assert.equal(saved.status, 200)
    assert.deepEqual(saved.json.accepted.sort(), ['soundEnabled', 'soundPreset', 'soundVolume'])
    const state = await call('state', { session: 'ses-sound-cfg', query: { root } })
    assert.equal(state.json.status.config.soundEnabled, false)
    assert.equal(state.json.status.config.soundPreset, 'bell')
    assert.equal(state.json.status.config.soundVolume, 0.8)
  })

  test('sound.events returns only the named session and only newer events', async () => {
    const { recordNotify } = await import('../host/sound.js')
    const session = 'ses-sound-' + Date.now()
    await recordNotify(session, 'turn-complete')
    await recordNotify(session, 'issue')
    const first = await call('sound.events', { session })
    assert.equal(first.status, 200)
    assert.deepEqual(first.json.events.map((e) => e.kind), ['turn-complete', 'issue'])
    const cursor = first.json.seq
    await recordNotify(session, 'error')
    const second = await call('sound.events', { session, query: { after: String(cursor) } })
    assert.deepEqual(second.json.events.map((e) => e.kind), ['error'])
    // 其他会话看不到，也不串
    const other = await call('sound.events', { session: 'ses-elsewhere-' + Date.now() })
    assert.deepEqual(other.json.events, [])
    // 缺 session 直接拒
    assert.equal((await call('sound.events')).status, 400)
  })
})
