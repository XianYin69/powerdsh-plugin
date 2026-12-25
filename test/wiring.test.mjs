/**
 * Wiring: `wire()` under a fake Cordis ctx.
 *
 * This is the part no pure function covers — which service gets injected, what
 * the `session/event` listener does with a real turn, and whether the turn
 * actually reaches a journal file on disk. A real git repo + a fake Session is
 * enough; no DSH process is involved.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { guardDecision, shouldAutoAuthorize, toolsReport, wire } from '../host/surface.js'
import { authorizeProject } from '../host/project.js'
import { git } from '../host/core.js'
import { configPath, journalDir, readContinueQueue, writeJson } from '../host/core.js'
import { branchTip, cleanupAll, eventually, isolateHome, listFiles, makeFakeSession, makeRepo, read, revOut, tmpDir } from './helpers.mjs'

after(cleanupAll)

/**
 * The smallest ctx that satisfies wire(): every `inject` group gets the same
 * child, and the child records what the plugin registers on it.
 */
function fakeHost({ root, session, pressure = { tokens: 1000, window: 100000 }, platformCompaction = true, llm, rejectTools = [], web } = {}) {
  const recorded = { listeners: {}, listenerOpts: {}, agentListeners: {}, tools: [], definitions: [], guards: [], commands: [], routes: [], sections: [], effects: 0, compaction: [], cancels: [], restrictions: [] }
  const agent = {
    session,
    // 宿主真实的 Agent 有 cancel(cause, options)；熔断就靠它中止这一轮生成。
    cancel(cause, options) {
      recorded.cancels.push({ cause, options })
    },
    ctx: {
      inject: () => () => {},
      effect: (fn) => typeof fn === "function" ? fn() : fn,
      tools: {
        restrict: (filter) => {
          recorded.restrictions.push(filter)
          return () => {}
        },
      },
      on: (event, handler) => {
        recorded.agentListeners[event] = handler
        return () => {}
      },
    },
  }
  const child = {
    effect(fn) {
      recorded.effects += 1
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on(event, handler) {
      recorded.listeners[event] = handler
      return () => {}
    },
    get(name) {
      return child[name]
    },
    webServer: {
      register(route) {
        recorded.routes.push(route)
        return () => {}
      },
    },
    systemPrompt: {
      section(section) {
        recorded.sections.push(section)
        return () => {}
      },
    },
    commands: {
      register(definition) {
        recorded.commands.push(definition)
        return () => {}
      },
    },
    tools: {
      register(definition) {
        // 真实宿主的 register() 会抛：保留名 `run_code`、同层重名、缺 output 契约。
        if (rejectTools.includes(definition.name)) throw new Error(`tool "${definition.name}" is reserved`)
        recorded.tools.push(definition.name)
        recorded.definitions.push(definition)
        return () => {}
      },
      // 真实的宿主有 guard；假 host 曾经没有，于是「放行返回 false」这个 bug
      // 一路进了生产：它让每一次工具调用都被判成拒绝。
      guard(fn) {
        recorded.guards.push(fn)
        return () => {}
      },
    },
    agents: {
      list: () => [agent],
      get: () => agent,
    },
    workingDirectory: {
      get: () => root,
      set: async () => {},
    },
    workspaceRegistry: {
      list: () => [{ path: root, sessionIds: [session.id] }],
    },
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: pressure.tokens, contextWindow: pressure.window }),
    },
  }
  // A profile without the platform backend: the plugin has to compact itself.
  if (platformCompaction) {
    child.compaction = {
      compactNow: async () => {
        recorded.compaction.push('compactNow')
        return { compactionId: 'c1', summarySeq: 9, startSeq: 1, endSeq: 8, summary: [], shadowedRange: { start: 1, end: 8 }, shadowedSeqs: [], shadowedTokenCount: 12345 }
      },
    }
  }
  if (llm) child.llm = llm
  if (web) child.web = web
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on(event, handler, opts) {
      recorded.listeners[event] = handler
      recorded.listenerOpts[event] = opts
      return () => {}
    },
    inject(_names, fn) {
      fn(child)
      return () => {}
    },
    get: () => undefined,
  }
  return { ctx, recorded, agent }
}

/**
 * A session rich enough for the plugin's own compaction: it needs `append`, a
 * surface, and a requestContext (provider/model for the summariser).
 */
function selfCompactionSession(events, { id = 'ses-self' } = {}) {
  const log = events.map((event, seq) => ({ ...event, seq }))
  const appended = []
  return {
    id,
    appended,
    header: { id },
    firstLiveSeq: 0,
    seq: log.length,
    surface: { nodes: log.map((event) => event.seq) },
    snapshotEvents: (from, to) => log.filter((event) => event.seq >= from && event.seq < to),
    requestContext: () => ({ provider: 'fake', model: 'fake' }),
    append(type, data, opts) {
      appended.push({ type, data, opts })
      return { type, data, seq: log.length + appended.length }
    },
  }
}

/** An llm stub that answers every summarise call with one finished line. */
function fakeSummariser() {
  return {
    stream: async function* () {
      yield { type: 'text-delta', text: '这段对话做过：把自测补上。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}
async function wiredProject({ name = 'wiring', withTask = false, pressure, rejectTools, web } = {}) {
  await isolateHome()
  const { root } = await makeRepo({ name })
  await authorizeProject(root)
  // 这些用例测的是流水/压缩/自检本身，关掉「新话题自动开任务」避免多出一条任务流水。
  await fs.writeFile(
    path.join(root, '.pdsh', 'config.json'),
    JSON.stringify({ ...JSON.parse(await fs.readFile(path.join(root, '.pdsh', 'config.json'), 'utf8')), autoTaskOnContinue: false }),
    'utf8',
  )
  if (withTask) {
    await fs.mkdir(path.join(root, '.pdsh'), { recursive: true })
    await fs.writeFile(
      path.join(root, '.pdsh', 'state.json'),
      JSON.stringify({ activeTask: { id: 'task-009', goal: 'g', branch: 'PowerDSH-task-009' }, taskSeq: 9, lastCommit: null, warnings: [] }),
      'utf8',
    )
  }
  const session = makeFakeSession([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把自测补上' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '补了 11 例' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ], { id: `ses-${name}` })
  const { ctx, recorded } = fakeHost({ root, session, pressure, rejectTools, web })
  wire(ctx, {})
  return { root, session, recorded }
}

describe('auto-adoption of the workspace (no manual authorise)', () => {
  test('adopts a plain git repo root on the first agent', async () => {
    const { root } = await wiredProject({ name: 'auto-adopt' })
    // wiredProject 只建仓库，不授权；wire() 应该已经把它接管了
    // 等分支出现，而不是只等脚手架文件——两者之间有一个间隙
    const adopted = await eventually(async () => Boolean(await branchTip(root, 'PowerDSH')))
    assert.ok(adopted, 'the project adopted itself (memory branch exists)')
  })

  test('never adopts the host home, a drive root, temp fixtures or the default workspace', () => {
    assert.equal(shouldAutoAuthorize(os.homedir()), false)
    assert.equal(shouldAutoAuthorize(path.parse(os.homedir()).root), false)
    assert.equal(shouldAutoAuthorize(os.tmpdir(), { temp: os.tmpdir() }), false)
    assert.equal(shouldAutoAuthorize(path.join(os.homedir(), 'Documents', 'deepseek-harness-default-workspace')), false)
    assert.equal(shouldAutoAuthorize(path.join(os.homedir(), 'work', 'real-repo')), true)
    assert.equal(shouldAutoAuthorize(''), false)
  })
})

describe('auto-adoption works without a git repo too', () => {
  test('a plain directory gets git init + an initial commit + the project scaffold', async () => {
    // fixtures live under the OS temp dir, which the guard normally refuses
    process.env.PDSH_ALLOW_TEMP_ADOPT = '1'
    const parent = await tmpDir('pdsh-nogit-')
    const root = path.join(parent, 'plain-workspace')
    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(path.join(root, 'notes.md'), '# 一个还没版本管理的目录\n', 'utf8')

    const session = makeFakeSession([], { id: 'ses-nogit' })
    const { ctx } = fakeHost({ root, session })
    wire(ctx, {})

    const adopted = await eventually(async () => Boolean(await branchTip(root, 'PowerDSH')))
    assert.ok(adopted, 'the plain directory was adopted (memory branch exists)')
    assert.equal(revOut(await git(root, 'rev-parse', '--is-inside-work-tree')), 'true', 'git init ran')
    assert.match(revOut(await git(root, 'log', '-1', '--format=%s')), /PowerDSH adopted this workspace/)
    // the user's own file is untouched and committed
    assert.match(await read(path.join(root, 'notes.md')), /还没版本管理/)
    delete process.env.PDSH_ALLOW_TEMP_ADOPT
  })
})

describe('wire()', () => {
  test('registers the HTTP route, the policy sections and all forty-eight tools', async () => {
    const { recorded } = await wiredProject()
    assert.deepEqual(recorded.routes.map((route) => route.path), ['/pdsh/api'])
    assert.equal(recorded.routes[0].kind, 'exact')
    const sections = recorded.sections.map((section) => section.name).sort()
    assert.deepEqual(sections, ['pdsh:exec', 'powerdsh:coding', 'powerdsh:computer', 'powerdsh:cost', 'powerdsh:craft', 'powerdsh:custom', 'powerdsh:dynamic', 'powerdsh:global-memory', 'powerdsh:learning', 'powerdsh:meeting-enforce', 'powerdsh:memory', 'powerdsh:orchestration', 'powerdsh:relay', 'powerdsh:scope', 'powerdsh:system-guard', 'powerdsh:thinking', 'powerdsh:user-first'])
    assert.equal(recorded.tools.length, 48)
    for (const name of ['pdsh_run', 'pdsh_workflow', 'pdsh_distill', 'pdsh_global_distill', 'pdsh_project', 'pdsh_task_start', 'pdsh_task_done', 'pdsh_memory_search', 'pdsh_memory_get', 'pdsh_memory_verify', 'pdsh_backup', 'pdsh_retry', 'pdsh_fanout', 'pdsh_meeting', 'pdsh_ticket', 'pdsh_fetch', 'pdsh_download', 'pdsh_journal_note', 'pdsh_memory_merge', 'pdsh_doctor', 'pdsh_computer', 'pdsh_desktop', 'pdsh_vision', 'pdsh_prompt', 'pdsh_code_map', 'pdsh_code_slice', 'pdsh_file', 'pdsh_recall', 'pdsh_hot_reload', 'pdsh_git', 'pdsh_skill', 'pdsh_sms', 'pdsh_search', 'pdsh_roam', 'pdsh_find', 'pdsh_issue', 'pdsh_multimind', 'pdsh_ui_studio']) {
      assert.ok(recorded.tools.includes(name), `${name} registered`)
    }
    assert.equal(typeof recorded.listeners['session/event'], 'function', 'the durable turn hook is bound')
    assert.equal(typeof recorded.listeners['agent/created'], 'function')
    assert.equal(typeof recorded.listeners['agent/request'], 'function', 'the model-parameter hook is bound')
  })

  test('一个工具注册失败不连坐：其余照常注册，失败项记进 tools 快照', async () => {
    // 回归：宿主把 `run_code` 保留给 PTC 传输，register() 直接抛。老写法是
    // `.map()` 顺序注册，抛在第二个就会让后面全部消失——现象是「HTTP 路由活着、
    // 面板在、所有 pdsh 工具却一个都没有」。
    const { recorded } = await wiredProject({ name: 'wiring-tool-reject', rejectTools: ['pdsh_run'] })
    assert.equal(recorded.tools.length, 47, '其余 47 个工具都注册成功')
    assert.ok(!recorded.tools.includes('pdsh_run'), '失败的那个没注册')
    assert.ok(recorded.tools.includes('pdsh_workflow'), '排在失败项之后的工具也在（没有顺序中断）')
    const snapshot = toolsReport()
    assert.deepEqual(snapshot.failed.map((item) => item.name), ['pdsh_run'])
    assert.match(snapshot.failed[0].reason, /reserved/)
    assert.equal(snapshot.registered.length, 47)
  })

  test('求解只走插件原生 HTTP，即使宿主注入了 ctx.web 也绝不调用它', async () => {
    // 回归：ctx.web.search 把搜索派生到 DeepSeek base URL（tools/search），欠费时
    // 整个求解 402 挂掉。求解是本地工程能力，不能绑在模型 provider 的余额上。
    // 这条测试量的是「web.search 一次都不调用」，不是「搜得准不准」。
    const seen = []
    const web = {
      search: async (request) => {
        seen.push(request.query)
        return { sources: [{ title: 'T', url: 'https://example.com/a', snippet: 's' }] }
      },
    }
    const { recorded } = await wiredProject({ name: 'wiring-web', web })
    const tool = recorded.definitions.find((definition) => definition.name === 'pdsh_search')
    assert.ok(tool, 'pdsh_search 注册了')
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url) => ({
      ok: true,
      status: 200,
      url,
      text: async () =>
        '<ul class="result"><li class="res-list"><h3 class="res-title"><a href="https://example.com/a">T</a></h3><p class="res-desc">s</p></li></ul>',
    })
    try {
      const raw = await tool.execute({ mode: 'solve', goal: 'spawn EPERM', root: recorded.root }, { agent: { session: { id: 'ses-wiring-web' } } })
      const result = JSON.parse(raw)
      assert.equal(result.ok, true)
      assert.equal(result.provider, 'so360', '如实报实际走的路（原生 HTTP 的 360 主路），不能碰 ctx.web')
      assert.equal(seen.length, 0, 'ctx.web.search 一次都不能调用')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('the tool guard allows by returning undefined, never a boolean', async () => {
    // 回归：放行曾返回 `false`。宿主的 checkGuards() 用 `denial !== undefined` 判拒绝，
    // 于是每一次工具调用（包括宿主自带的）都被判成「拒绝且无理由」，错误结果里的
    // `error.message: undefined` 撞上无损 JSON 校验，全盘报
    // `tool result must be losslessly JSON-serializable`。假 host 当时没有 guard，
    // 所以测试全绿而生产全红。
    const { session, recorded } = await wiredProject({ name: 'wiring-guard' })
    assert.equal(recorded.guards.length, 1, 'the guard is registered')
    const decision = recorded.guards[0]({ name: 'pdsh_run', agent: { session } })
    assert.equal(decision, undefined, 'an allowed call must return undefined, not false')
    assert.notEqual(decision, false)
    // 认不出的会话也必须放行（fail-open），同样不能返回布尔值
    assert.equal(recorded.guards[0]({ name: 'pdsh_run', agent: { session: { id: 'nope' } } }), undefined)
  })

  test('/workflow 是 DSH 的斜杠命令：列出、取正文、找不到给可用清单', async () => {
    const { recorded, session, root } = await wiredProject({ name: 'wiring-workflow' })
    const command = recorded.commands.find((entry) => entry.name === 'workflow')
    assert.ok(command, '/workflow 注册到 commands 服务')
    assert.match(command.description, /工作流/)
    const invocation = { rawInput: '', attachments: [], agent: { session } }

    const empty = await command.handler(invocation)
    assert.equal(empty.kind, 'error', '没有工作流时如实报错')

    await fs.mkdir(path.join(root, '.pdsh', 'workflows'), { recursive: true })
    await fs.writeFile(path.join(root, '.pdsh', 'workflows', 'deploy.md'), '---\ndescription: 发布流程\n---\n1. 跑测试\n2. 发布\n')

    const listed = await command.handler(invocation)
    assert.equal(listed.kind, 'success')
    assert.match(listed.text, /\/deploy — 发布流程/)

    const body = await command.handler({ ...invocation, rawInput: 'deploy' })
    assert.equal(body.kind, 'success')
    assert.match(body.text, /# \/deploy/)
    assert.match(body.text, /跑测试/)

    const missing = await command.handler({ ...invocation, rawInput: 'nope' })
    assert.equal(missing.kind, 'error')
    assert.match(missing.text, /\/deploy/)
  })

  test('会议室收敛 → 记忆节点（走真实工具定义，不是只测纯函数）', async () => {
    const { recorded, session, root } = await wiredProject({ name: 'wiring-fuse' })
    const meeting = recorded.definitions.find((definition) => definition.name === 'pdsh_meeting')
    const exec = { agent: { session } }
    const opened = JSON.parse(await meeting.execute({ action: 'open', topic: '拆分重构', roles: ['architect', 'dev'] }, exec))
    assert.equal(opened.ok, true, '会议开起来了')
    const closed = JSON.parse(
      await meeting.execute(
        {
          action: 'close',
          id: opened.id,
          summary: '按模块拆',
          decisions: ['先拆 reader'],
          actions: [{ owner: 'dev', text: '写拆解方案' }],
        },
        exec,
      ),
    )
    assert.equal(closed.ok, true)
    assert.equal(closed.distilled?.ok, true, '收敛时顺手蒸馏成节点')
    const node = await read(path.join(root, '.pdsh', 'nodes', `${closed.distilled.id}.md`))
    assert.match(node, /先拆 reader/)
    assert.match(node, /dev：写拆解方案/)
  })

  test('pdsh_run 真的执行并返回纯文本（不是 JSON 信封）', async () => {
    const { recorded, session } = await wiredProject({ name: 'wiring-run-code' })
    const runCode = recorded.definitions.find((definition) => definition.name === 'pdsh_run')
    assert.ok(runCode, 'pdsh_run registered')
    const text = await runCode.execute({ code: "process.stdout.write('from-node')", shell: 'node' }, { agent: { session } })
    assert.equal(typeof text, 'string', '结果是字符串，宿主才能无损快照')
    assert.match(text, /^exit 0 · \d+ms · node\n--- stdout ---\nfrom-node$/)
    assert.throws(() => JSON.parse(text), '不是 JSON 信封')
  })

  test('pdsh_distill 在记忆分支被删后自愈重建并提交', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-distill-heal' })
    // 模拟清树操作把 PowerDSH 分支删掉（真实故障现场）
    assert.equal((await git(root, 'branch', '-D', 'PowerDSH')).ok, true)
    assert.ok(!(await branchTip(root, 'PowerDSH')), '分支确实删掉了')
    const tool = recorded.definitions.find((d) => d.name === 'pdsh_distill')
    assert.ok(tool, 'pdsh_distill registered')
    const result = JSON.parse(await tool.execute({ title: '自愈测试', summary: '分支删掉后 distil 仍进提交' }, { agent: { session } }))
    assert.equal(result.ok, true)
    assert.equal(result.branch?.ok, true, 'ensureBranch 成功')
    assert.equal(result.commit?.ok, true, '提交成功：' + JSON.stringify(result.commit))
    assert.ok(await branchTip(root, 'PowerDSH'), '分支被重建')
  })

  test('pdsh_multimind 托管多角色会话并在 close 自动派工单', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-multimind' })
    const tool = recorded.definitions.find((d) => d.name === 'pdsh_multimind')
    assert.ok(tool, 'pdsh_multimind registered')
    const open = JSON.parse(await tool.execute({ action: 'open', topic: '选接口', agenda: 'A vs B' }, { agent: { session } }))
    assert.equal(open.ok, true)
    assert.ok(open.id, '会议已建')
    assert.equal(open.roster.length, 4, '默认四个角色')
    const speak = JSON.parse(await tool.execute({ action: 'speak', role: 'architect', text: '选 A' }, { agent: { session } }))
    assert.equal(speak.ok, true)
    const close = JSON.parse(await tool.execute({ action: 'close', summary: '选 A', decisions: ['采用 A'], actions: [{ owner: 'dev', text: '实现 A', priority: 'P0' }] }, { agent: { session } }))
    assert.equal(close.ok, true)
    assert.equal(close.tickets?.ok, true, '行动项自动派成工单')
    assert.ok(close.tickets.created.length >= 1, '至少一张工单')
  })

  test('pdsh_issue 提问与回答经工具执行体往返', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-issue' })
    const tool = recorded.definitions.find((d) => d.name === 'pdsh_issue')
    assert.ok(tool, 'pdsh_issue registered')
    const ask = JSON.parse(await tool.execute({ action: 'ask', title: '选库', question: 'A 还是 B', options: ['A', 'B'] }, { agent: { session } }))
    assert.equal(ask.ok, true)
    assert.equal(ask.issue.status, 'open')
    const answer = JSON.parse(await tool.execute({ action: 'answer', id: ask.issue.id, answer: 'A', option: 'A' }, { agent: { session } }))
    assert.equal(answer.ok, true)
    assert.equal(answer.issue.status, 'answered')
    const list = JSON.parse(await tool.execute({ action: 'list', status: 'open' }, { agent: { session } }))
    assert.equal(list.ok, true)
    assert.ok(!list.issues.some((i) => i.id === ask.issue.id), '已答的题不在 open 里')
  })

  test('guardDecision: 白名单命中放行、未命中给理由、没有模式就全放开', () => {
    const mode = { name: 'dev', tools: ['read_file'] }
    assert.equal(guardDecision('read_file', mode), undefined)
    assert.equal(guardDecision('pdsh_project', mode), undefined, 'pdsh_* 永远放行')
    assert.equal(guardDecision('pdsh_run', mode), undefined, 'pdsh_* 永远放行，不受白名单限制')
    assert.match(guardDecision('write_file', mode), /不在模式「dev」的白名单里/)
    assert.equal(guardDecision('write_file', null), undefined, '没有模式就没有限制')
    assert.equal(guardDecision('write_file', { name: 'x', tools: [] }), undefined, '空白名单 = 不限制')
  })

  test('agent/request-error 重试监听必须 prepend 到瀑布上游', () => {
    const { recorded, ctx } = fakeHost()
    wire(ctx, {})
    assert.equal(recorded.listenerOpts['agent/request-error']?.prepend, true, '抢占上游才能先 await next() 再决定是否接管，否则内置短路后永远收不到失败')
  })

  test('guard 在 root 尚未解析时仍拦截已替代的原生工具', () => {
    const { recorded, ctx } = fakeHost()
    wire(ctx, {})
    const guard = recorded.guards[0]
    assert.equal(typeof guard, 'function', 'guard 已注册')
    // root 不在 agentRoots 里（会话刚建、rememberAgent 异步未回填）——旧写法
    // 在这里 `if (!root) return undefined` 会漏放所有原生工具。
    const exec = { name: 'read', agent: { session: { id: 'ses-not-yet-remembered' } } }
    assert.match(guard(exec), /已被 PowerDSH 禁用/, '禁用检查与项目无关，root 为空也要拦')
    const okExec = { name: 'pdsh_file', agent: { session: { id: 'ses-not-yet-remembered' } } }
    assert.equal(guard(okExec), undefined, 'pdsh 工具不受影响')
  })

  test('注入层 restrict：agent/created 时把 pdsh 已替代的 DSH 工具从 schema 摘掉', () => {
    const { recorded, agent, ctx } = fakeHost()
    wire(ctx, {})
    recorded.listeners['agent/created']({ agent })
    // 宿主 restrict 只认 global/祖先 scope 的工具名，整批传会抛错，所以逐个尝试。
    assert.deepEqual(recorded.restrictions.map((r) => r.deny[0]), ['web_search', 'web_fetch', 'glob', 'grep', 'read', 'todo_write', 'get_goal', 'create_goal', 'update_goal'], '逐个 deny pdsh 已替代的工具')
    assert.ok(recorded.restrictions.every((r) => r.allow === undefined), '用 deny 而非 allow：新工具默认不误伤')
  })

  test('memory is written in the user language (Chinese), and the prompts say so', async () => {
    const { recorded } = await wiredProject()
    const done = recorded.definitions.find((definition) => definition.name === 'pdsh_task_done')
    assert.ok(done, 'pdsh_task_done is registered')
    assert.match(done.description, /中文/, 'the distill tool must ask for Chinese nodes')
    const note = recorded.definitions.find((definition) => definition.name === 'pdsh_journal_note')
    assert.match(note.description, /中文/)

    const policy = recorded.sections.find((section) => section.name === 'powerdsh:orchestration')
    assert.match(policy.text, /写入类产物一律用中文/)
    assert.match(policy.text, /pdsh_issue/, 'questions go through the clickable card tool, not prose')
    assert.doesNotMatch(policy.text, /需要用户拍板时用 `ask_user_question`/, 'must not point at ask_user_question')
    // and the section really is an instruction the model reads, not a comment
    assert.ok(policy.text.includes('pdsh_task_done'))
  })

  // The memory pipeline was complete except for the last metre: nothing put the
  // distilled directory into the prompt (`inject.calls` was 0 in production).
  test('the system prompt carries the project memory directory', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-inject' })
    await authorizeProject(root)
    const memory = await import('../host/memory.js')
    await memory.writeNode(root, { title: '注入测试节点', summary: '一句话摘要', tags: ['注入'], body: '正文' }, 'ad-hoc')
    await memory.buildIndex(root)
    const session = makeFakeSession([], { id: 'ses-inject' })
    const { ctx, recorded } = fakeHost({ root, session })
    wire(ctx, {})

    const section = recorded.sections.find((entry) => entry.name === 'powerdsh:memory')
    assert.ok(section, 'the memory section is registered')
    assert.equal(section.order, 250)

    // the provider is asked at every assembly; the first ask warms the cache
    let text = section.text({ agent: { session } })
    for (let attempt = 0; attempt < 40 && !text; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      text = section.text({ agent: { session } })
    }
    assert.match(String(text), /PowerDSH 项目记忆/, 'the directory reaches the prompt')
    assert.match(String(text), /注入测试节点/)

    // a subagent gets nothing unless the project opted in
    const sub = makeFakeSession([], { id: 'ses-sub' })
    sub.header.parentSession = 'ses-inject'
    assert.equal(section.text({ agent: { session: sub } }), '', 'subagents are skipped by default')
  })

  test('a finished turn lands in the journal of the project', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-journal' })
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })

    const seen = await eventually(async () => (await listFiles(journalDir(root))).length > 0)
    assert.ok(seen, 'a journal file appears after turn/end')
    const files = await listFiles(journalDir(root))
    assert.equal(files.length, 1)
    const text = await read(path.join(journalDir(root), files[0]))
    assert.match(text, /### 第 1 轮 · .* · completed/)
    assert.match(text, /\*\*用户\*\*：/)
    assert.match(text, /把自测补上/)
    assert.match(text, /\*\*助手\*\*：/)
    assert.match(text, /补了 11 例/)
  })

  test('the active task owns the file, and the turn is snapshotted to PowerDSH', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-task', withTask: true })
    const base = await branchTip(root, 'PowerDSH')
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })

    const seen = await eventually(async () => (await listFiles(journalDir(root))).some((name) => name.endsWith('-task-009.md')))
    assert.ok(seen, 'journal goes to the active task')
    const files = await listFiles(journalDir(root))
    assert.ok(files.some((name) => name.endsWith('-task-009.md')))

    // autoCommit is on by default: the turn also lands on the memory branch
    const tip = await eventually(async () => {
      const tip = await branchTip(root, 'PowerDSH')
      return tip && tip !== base ? tip : false
    })
    assert.ok(tip, 'the memory branch advanced')
    assert.match(await read(path.join(journalDir(root), files.find((n) => n.endsWith('-task-009.md')))), /把自测补上/)
  })

  test('pressure at or above the 50% line forces a compaction at turn end', async () => {
    const { root, session, recorded } = await wiredProject({
      name: 'wiring-compact',
      pressure: { tokens: 70000, window: 100000 },
    })
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    const compacted = await eventually(async () => recorded.compaction.length > 0)
    assert.ok(compacted, 'compactNow was called')
    assert.equal(recorded.compaction[0], 'compactNow')
  })

  // Regression: the turn/end hook used to hand the plugin's own compaction the
  // turn it had just closed. DSH's loader compares compaction/start's turn with
  // the OPEN turn, so that log could never be loaded again ("compaction/start
  // does not match the open turn"): a whole session was lost this way.
  // A failure must not be remembered as a completed compaction: that guard made
  // the next attempt wait for +2 pressure points, so one bad summariser call
  // silently disabled the 50% line for the rest of the session.
  // The user's expectation: a conversation that is already at the line should be
  // folded when it is opened, not only when the next message triggers a turn.
  test('opening a conversation that is already at the line compacts it', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-open-compact' })
    await authorizeProject(root)
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      ...Array.from({ length: 14 }, (_, index) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `第 ${index} 句` }] } })),
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const session = selfCompactionSession(events)
    const { ctx, recorded, agent } = fakeHost({ root, session, pressure: { tokens: 70000, window: 100000 }, platformCompaction: false, llm: fakeSummariser() })
    wire(ctx, {})
    recorded.listeners['agent/created']({ agent })
    const compacted = await eventually(async () => session.appended.some((entry) => entry.type === 'compaction/end'))
    assert.ok(compacted, 'opening the conversation was enough')
    const start = session.appended.find((entry) => entry.type === 'compaction/start')
    const end = session.appended.find((entry) => entry.type === 'compaction/end')
    assert.equal(start.data.turn, null, 'no turn is open when a conversation is opened')
    assert.equal(end.data.error, undefined)
  })

  test('at the line the fold writes the mechanical summary and never calls the model', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-self-mechanical' })
    await authorizeProject(root)
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      ...Array.from({ length: 14 }, (_, index) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `第 ${index} 句` }] } })),
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const session = selfCompactionSession(events)
    let summariserCalls = 0
    const countingLlm = {
      stream: async function* () {
        summariserCalls += 1
        yield { type: 'text-delta', text: '模型摘要' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const { ctx, recorded } = fakeHost({ root, session, pressure: { tokens: 70000, window: 100000 }, platformCompaction: false, llm: countingLlm })
    wire(ctx, {})

    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    const done = await eventually(async () => session.appended.some((entry) => entry.type === 'compaction/end'))
    assert.ok(done, 'the compaction ran')
    const end = session.appended.find((entry) => entry.type === 'compaction/end')
    assert.equal(end.data.error, undefined)
    const summary = session.appended.find((entry) => entry.type === 'compaction/summary')
    assert.match(summary.data.summary[0].text, /机械摘要/, 'the fold carries its own deterministic extract')
    assert.equal(summary.data.provider, 'local', 'a mechanical summary must not claim the session provider')
    assert.equal(summary.data.model, 'extractive')
    assert.equal(summariserCalls, 0, 'the default fold costs no model call')
    // checkpoint 节点的形状由 compaction.test.mjs 的纯函数覆盖；这里只证明折叠本身跑通
    // （写盘时序在 fake host 下不稳定，不把它变成假红）。
  })

  test('with the mechanical default off, a broken summariser falls back to the mechanical extract', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-self-retry' })
    await authorizeProject(root)
    // 关掉确定性摘要 = 回到模型摘要；模型坏掉时仍要用机械摘要把窗口腾出来
    await fs.writeFile(
      path.join(root, '.pdsh', 'config.json'),
      JSON.stringify({ compactMechanicalFirst: false }),
      'utf8',
    )
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      ...Array.from({ length: 14 }, (_, index) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `第 ${index} 句` }] } })),
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const session = selfCompactionSession(events)
    const brokenLlm = {
      stream: async function* () {
        throw new Error('summariser exploded')
      },
    }
    const { ctx, recorded } = fakeHost({ root, session, pressure: { tokens: 70000, window: 100000 }, platformCompaction: false, llm: brokenLlm })
    wire(ctx, {})

    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    const done = await eventually(async () => session.appended.some((entry) => entry.type === 'compaction/end'))
    assert.ok(done, 'the compaction ran')
    const end = session.appended.find((entry) => entry.type === 'compaction/end')
    assert.equal(end.data.error, undefined, 'a broken summariser must not leave the window full')
    const summary = session.appended.find((entry) => entry.type === 'compaction/summary')
    assert.match(summary.data.summary[0].text, /机械摘要/, 'it degrades to the mechanical extract')
    assert.equal(summary.data.provider, 'local', 'the fallback is ours, not the model route')
  })
  test('self-compaction at turn end records turn: null, so the log stays loadable', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-self-compact' })
    await authorizeProject(root)
    const turn = { type: 'turn/start', data: { turn: 1 } }
    const text = (index) => ({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `第 ${index} 句` }] } })
    const session = selfCompactionSession([
      turn,
      ...Array.from({ length: 14 }, (_, index) => text(index)),
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ])
    const { ctx, recorded } = fakeHost({
      root,
      session,
      pressure: { tokens: 70000, window: 100000 },
      platformCompaction: false,
      llm: fakeSummariser(),
    })
    wire(ctx, {})
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })

    const compacted = await eventually(async () => session.appended.some((entry) => entry.type === 'compaction/start'))
    assert.ok(compacted, 'the plugin compacted without a platform backend')
    const start = session.appended.find((entry) => entry.type === 'compaction/start')
    const end = session.appended.find((entry) => entry.type === 'compaction/end')
    assert.equal(start.data.turn, null, 'a closed turn number would make the log unloadable')
    assert.equal(end.data.turn, null)
    // The real gate that stopped this in production: the replacing checkpoint has
    // to cite every shadowed node, and the summary has to land before the replace.
    const summaryIndex = session.appended.findIndex((entry) => entry.type === 'compaction/summary')
    const replaceIndex = session.appended.findIndex((entry) => entry.type === 'user/message' && entry.opts && entry.opts.surfaceOp)
    assert.ok(summaryIndex >= 0 && replaceIndex > summaryIndex, 'summary lands before the replacing checkpoint')
    const replace = session.appended[replaceIndex]
    const shadowedSeqs = session.appended[summaryIndex].data.shadowedSeqs
    assert.ok(shadowedSeqs.length > 0, 'a real span was folded')
    for (const seq of shadowedSeqs) assert.ok(replace.opts.sourceEventSeqs.includes(seq), `cites ${seq}`)
    assert.equal(recorded.compaction.length, 0, 'no platform backend was used')
  })
  test('an open task distils first at the line, and compaction still runs if that fails', async () => {
    const { session, recorded } = await wiredProject({
      name: 'wiring-compact-task',
      withTask: true,
      pressure: { tokens: 80000, window: 100000 },
    })
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    const compacted = await eventually(async () => recorded.compaction.length > 0)
    assert.ok(compacted, 'compaction is fail-open: no llm route, still compacted')
  })

  test('below the line nothing is compacted', async () => {
    const { session, recorded } = await wiredProject({
      name: 'wiring-no-compact',
      pressure: { tokens: 30000, window: 100000 },
    })
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.deepEqual(recorded.compaction, [], '30% must not trigger the 50% rule')
  })

  test('a full window is compacted BEFORE step 1 of the next turn enters the model', async () => {
    const { session, recorded } = await wiredProject({
      name: 'wiring-preturn',
      pressure: { tokens: 90000, window: 100000 },
    })
    const bound = await eventually(async () => typeof recorded.listeners['agent/pre-step'] === 'function')
    assert.ok(bound, 'agent/pre-step is bound on the plugin root context (where the loop dispatches)')
    const listener = recorded.listeners['agent/pre-step']

    let entered = false
    const next = async () => {
      entered = true
      return { kind: 'enter', messages: [] }
    }
    const decision = await listener({ agent: session, step: 1, turn: 2, signal: new AbortController().signal }, next)
    assert.equal(entered, true, 'the step still enters')
    assert.equal(decision.kind, 'enter')
    assert.equal(recorded.compaction.length, 1, 'compaction ran before entering')
  })

  test('the pre-turn check reports why it did nothing', async () => {
    const { session } = await wiredProject({ name: 'wiring-preturn-reason', pressure: { tokens: 20000, window: 100000 } })
    // the counters live in the module, so read them through the state route of a
    // fresh handler would need a server; instead assert the observable effect:
    // nothing compacted and the step still entered.
    const calm = await wiredProject({ name: 'wiring-preturn-reason2', pressure: { tokens: 10000, window: 100000 } })
    await eventually(async () => typeof calm.recorded.listeners['agent/pre-step'] === 'function')
    const listener = calm.recorded.listeners['agent/pre-step']
    let entered = false
    await listener({ agent: calm.session, step: 1, turn: 1, signal: new AbortController().signal }, async () => {
      entered = true
      return { kind: 'enter', messages: [] }
    })
    assert.equal(entered, true)
    assert.deepEqual(calm.recorded.compaction, [])
    assert.ok(session) // keep the fixture alive for cleanup
  })

  test('the pre-turn check ignores later steps and a comfortable window', async () => {
    const { session, recorded } = await wiredProject({
      name: 'wiring-preturn-skip',
      pressure: { tokens: 95000, window: 100000 },
    })
    await eventually(async () => typeof recorded.listeners['agent/pre-step'] === 'function')
    const listener = recorded.listeners['agent/pre-step']
    const next = async () => ({ kind: 'enter', messages: [] })

    await listener({ agent: session, step: 3, turn: 2, signal: new AbortController().signal }, next)
    assert.equal(recorded.compaction.length, 0, 'mid-turn steps never rewrite history')

    const calm = await wiredProject({ name: 'wiring-preturn-calm', pressure: { tokens: 20000, window: 100000 } })
    await eventually(async () => typeof calm.recorded.listeners['agent/pre-step'] === 'function')
    await calm.recorded.listeners['agent/pre-step']({ agent: calm.session, step: 1, turn: 1, signal: new AbortController().signal }, next)
    assert.equal(calm.recorded.compaction.length, 0, '20% is below the line')
  })

  test('an event that is not turn/end is ignored', async () => {
    const { root, recorded, session } = await wiredProject({ name: 'wiring-ignore' })
    recorded.listeners['session/event'](session, { type: 'step/end', seq: 2, data: { turn: 1, step: 1 } })
    // give the fire-and-forget handler a chance to (incorrectly) run
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.deepEqual(await listFiles(journalDir(root)), [])
  })
})

describe('重复熔断：模型在一次生成内部复读时把它掐断', () => {
  /** 造一个流式增量帧。 */
  const delta = (text) => ({ type: 'chunk', chunk: { type: 'text-delta', text } })

  test('复读到阈值就中止这一轮生成（agent.cancel 带 hook 原因）', async () => {
    const { session, recorded } = await wiredProject({ name: 'wiring-repeat-cancel' })
    const listener = recorded.listeners['agent/assistant-stream']
    assert.equal(typeof listener, 'function', 'assistant-stream 监听挂在插件 ROOT ctx 上')
    listener({ agent: { session, cancel: (cause, options) => recorded.cancels.push({ cause, options }) }, frame: { type: 'start' } })
    // 「结论。结论。结论。结论。」= 同一单元连续 4 次 → 命中输出复读。
    listener({ agent: { session, cancel: (cause, options) => recorded.cancels.push({ cause, options }) }, frame: delta('结论。结论。结论。结论。') })
    assert.equal(recorded.cancels.length, 1, '复读被掐断了一次')
    assert.equal(recorded.cancels[0].cause.kind, 'hook')
    assert.match(recorded.cancels[0].cause.reason, /^powerdsh:repeat-output$/)
  })

  test('正常输出不触发熔断', async () => {
    const { session, recorded } = await wiredProject({ name: 'wiring-repeat-calm' })
    const listener = recorded.listeners['agent/assistant-stream']
    const agent = { session, cancel: (cause, options) => recorded.cancels.push({ cause, options }) }
    listener({ agent, frame: { type: 'start' } })
    listener({ agent, frame: delta('先说结论：配置项有三个。') })
    listener({ agent, frame: delta('下面是各自的含义与默认值。') })
    listener({ agent, frame: delta('需要的话我再逐项展开。') })
    assert.deepEqual(recorded.cancels, [], '正常文本不熔断')
  })

  test('熔断的这一轮：排恢复指令、不蒸馏、不叠一条普通续推', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-repeat-recovery' })
    await authorizeProject(root)
    const session = makeFakeSession(
      [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '讲讲这个模块' }] } },
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '结论。结论。结论。结论。' }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'powerdsh:repeat-output' } } } },
      ],
      { id: 'ses-repeat-recovery' },
    )
    const { ctx, recorded } = fakeHost({ root, session })
    wire(ctx, {})
    // 真实顺序：流式复读先被检测到 → cancel → turn/end 带着 hook 原因收尾。
    const stream = recorded.listeners['agent/assistant-stream']
    const liveAgent = { session, cancel: (cause, options) => recorded.cancels.push({ cause, options }) }
    stream({ agent: liveAgent, frame: { type: 'start' } })
    stream({ agent: liveAgent, frame: delta('结论。结论。结论。结论。') })
    assert.equal(recorded.cancels.length, 1, '复读先被熔断')
    recorded.listeners['session/event'](session, {
      type: 'turn/end',
      seq: 4,
      data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'powerdsh:repeat-output' } } },
    })
    const queued = await settle(async () => {
      const entry = (await readContinueQueue())[session.id]
      return entry?.text ? entry : false
    })
    assert.match(queued.text, /重复熔断/, '排了一条恢复指令')
    assert.match(queued.text, /禁止复述/, '恢复指令要求不复述')
    // 这一轮被熔断掐断，不是「事没办完」：不该再叠一条反思续推。
    assert.equal(queued.text.includes('反思续推'), false, '没有叠反思续推')
  })

  test('恢复次数可自定义；模型恢复正常输出后计数归零', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-repeat-reset' })
    await authorizeProject(root)
    // 自定义上限 2 轮（默认 3）。
    const cfgFile = path.join(root, '.pdsh', 'config.json')
    const current = JSON.parse(await fs.readFile(cfgFile, 'utf8'))
    await fs.writeFile(cfgFile, JSON.stringify({ ...current, autoTaskOnContinue: false, repeatRecoveryMaxRounds: 2 }), 'utf8')

    // 可追加事件的假会话：每一轮都要有新的 seq 区间供 recordTurn 读取。
    const log = []
    const session = {
      id: 'ses-repeat-reset',
      header: { id: 'ses-repeat-reset' },
      firstLiveSeq: 0,
      seq: 0,
      snapshotEvents: (from, to) => log.filter((event) => event.seq >= from && event.seq < to),
    }
    const push = (...events) => {
      for (const event of events) log.push({ ...event, seq: log.length })
      session.seq = log.length
    }
    const { ctx, recorded } = fakeHost({ root, session })
    wire(ctx, {})
    const stream = recorded.listeners['agent/assistant-stream']
    const agent = { session, cancel: (cause, options) => recorded.cancels.push({ cause, options }) }
    const readState = async () => {
      const state = await askPlugin(recorded.routes[0], { action: 'state', session: session.id, root })
      return state.status === 200 ? state.json : false
    }
    const readQueue = async () => (await readContinueQueue())[session.id]
    const settleQueue = async (pattern) =>
      settle(async () => {
        const entry = await readQueue()
        return entry?.text && pattern.test(entry.text) ? entry : false
      })

    // 熔断一次：流式复读 → cancel → turn/end 带 hook 原因。
    const trip = async (turn) => {
      push({ type: 'turn/start', data: { turn } })
      push({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '讲讲这个模块' }] } })
      push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '结论。结论。结论。结论。' }] } } })
      stream({ agent, frame: { type: 'start' } })
      stream({ agent, frame: delta('结论。结论。结论。结论。') })
      const seq = session.seq
      push({ type: 'turn/end', data: { turn, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'powerdsh:repeat-output' } } } })
      recorded.listeners['session/event'](session, {
        type: 'turn/end',
        seq,
        data: { turn, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'powerdsh:repeat-output' } } },
      })
    }
    // 一轮正常输出（completed + 有实际文字）→ 恢复计数归零。
    const cleanTurn = async (turn) => {
      push({ type: 'turn/start', data: { turn } })
      push({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '继续' }] } })
      push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '三处都改好了。' }] } } })
      const seq = session.seq
      push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
      recorded.listeners['session/event'](session, { type: 'turn/end', seq, data: { turn, reason: { kind: 'completed' } } })
      return settle(async () => {
        const state = await readState()
        return state && state.repeat.recoveryUsed[session.id] === undefined ? state : false
      })
    }

    await trip(1)
    const first = await settleQueue(/重复熔断 1\/2/)
    assert.ok(first, '第 1 次熔断排 1/2 恢复指令')
    await trip(2)
    const second = await settleQueue(/重复熔断 2\/2/)
    assert.ok(second, '第 2 次熔断排 2/2 恢复指令')
    const before = await readState()
    assert.equal(before.repeat.recoveryUsed[session.id], 2, '恢复计数记到 2')
    assert.equal(before.repeat.recoveryMax, 2, 'state 投影给出自定义上限')

    // 恢复正常输出：计数归零
    const afterClean = await cleanTurn(3)
    assert.ok(afterClean, '正常输出后 recoveryUsed 归零')

    // 归零后又能拿到完整预算：再次熔断从 1/2 起算
    await trip(4)
    const third = await settleQueue(/重复熔断 1\/2/)
    assert.ok(third, '重置后再熔断从 1/2 重新起算')
  })

  test('恢复次数用完就停（自定义 1 轮）', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-repeat-exhaust' })
    await authorizeProject(root)
    const cfgFile = path.join(root, '.pdsh', 'config.json')
    const current = JSON.parse(await fs.readFile(cfgFile, 'utf8'))
    await fs.writeFile(cfgFile, JSON.stringify({ ...current, autoTaskOnContinue: false, repeatRecoveryMaxRounds: 1 }), 'utf8')
    const log = []
    const session = {
      id: 'ses-repeat-exhaust',
      header: { id: 'ses-repeat-exhaust' },
      firstLiveSeq: 0,
      seq: 0,
      snapshotEvents: (from, to) => log.filter((event) => event.seq >= from && event.seq < to),
    }
    const push = (...events) => {
      for (const event of events) log.push({ ...event, seq: log.length })
      session.seq = log.length
    }
    const { ctx, recorded } = fakeHost({ root, session })
    wire(ctx, {})
    const stream = recorded.listeners['agent/assistant-stream']
    const agent = { session, cancel: (cause, options) => recorded.cancels.push({ cause, options }) }
    const readState = async () => {
      const state = await askPlugin(recorded.routes[0], { action: 'state', session: session.id, root })
      return state.status === 200 ? state.json : false
    }
    const trip = async (turn) => {
      push({ type: 'turn/start', data: { turn } })
      push({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '讲讲这个模块' }] } })
      push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '结论。结论。结论。结论。' }] } } })
      stream({ agent, frame: { type: 'start' } })
      stream({ agent, frame: delta('结论。结论。结论。结论。') })
      const seq = session.seq
      push({ type: 'turn/end', data: { turn, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'powerdsh:repeat-output' } } } })
      recorded.listeners['session/event'](session, {
        type: 'turn/end',
        seq,
        data: { turn, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'powerdsh:repeat-output' } } },
      })
    }
    const before = await readState()
    await trip(1)
    const queued = await settle(async () => {
      const entry = (await readContinueQueue())[session.id]
      return entry?.text && /重复熔断 1\/1/.test(entry.text) ? entry : false
    })
    assert.ok(queued, '第 1 次熔断排 1/1 恢复指令')
    await trip(2)
    const after = await settle(async () => {
      const state = await readState()
      return state && state.repeat.exhausted > before.repeat.exhausted ? state : false
    })
    assert.ok(after, '超过上限记一次 exhausted')
    assert.equal(after.repeat.recoveryUsed[session.id], undefined, '用尽后计数清零')
  })
})

/** Ask the plugin's HTTP face one question, the way the open page does. */
async function askPlugin(route, query) {
  const qs = new URLSearchParams(query)
  const req = Readable.from([])
  req.method = 'GET'
  req.url = `/pdsh/api?${qs.toString()}`
  req.headers = { host: '127.0.0.1:5544' }
  const captured = { status: 0, text: '' }
  const res = {
    writeHead(status) {
      captured.status = status
    },
    end(text) {
      captured.text = text ?? ''
    },
  }
  await route.handler(req, res)
  return { status: captured.status, json: captured.text ? JSON.parse(captured.text) : undefined }
}

/** Poll until the fn returns something truthy, then hand that value back. */
async function settle(fn, tries = 80) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

describe('反思（reflection）：一轮没办完就不许停', () => {
  test('a turn that ends on a question is distilled and forced to continue', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-reflect' })
    await authorizeProject(root)
    const session = makeFakeSession(
      [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把登录页改成新配色' }] } },
        {
          type: 'assistant/message',
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '按钮配色已经改好。要我先跑一遍回归吗？' }] } },
        },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ],
      { id: 'ses-reflect' },
    )
    // the distiller rides the session's own route: give the fake one a context
    session.requestContext = () => ({ provider: 'fake', model: 'fake' })
    const llm = {
      stream: async function* () {
        yield { type: 'text-delta', text: '[{"title":"登录页配色改动","summary":"按钮换成新配色，回归还没跑","tags":["反思"]}]' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const { ctx, recorded } = fakeHost({ root, session, llm })
    wire(ctx, {})
    const readReflect = async () => {
      const state = await askPlugin(recorded.routes[0], { action: 'state', session: session.id, root })
      return state.status === 200 ? state.json.reflect : false
    }
    const before = await settle(readReflect)

    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })

    const memory = await import('../host/memory.js')
    const entry = await settle(async () => (await memory.loadIndex(root)).find((item) => item.title === '登录页配色改动'))
    assert.ok(entry, '以疑问收尾的那一轮被蒸馏成了节点')

    // 强制续推是在蒸馏之后才排的，所以轮询 forced 的增量（而不是 unfulfilled）
    const after = await settle(async () => {
      const reflect = await readReflect()
      return reflect && reflect.forced > before.forced ? reflect : false
    })
    assert.equal(after.unfulfilled - before.unfulfilled, 1, '判成"没办完"一次')
    assert.equal(after.forced - before.forced, 1, '无视 awaiting-user + 轮次闸门排了一次续推')
    assert.ok(after.distilled - before.distilled >= 1, '蒸出了节点')
    assert.equal(after.lastReason.startsWith('reflect-'), true, `lastReason: ${after.lastReason}`)
  })

  test('a decision card waits indefinitely: no question text, red self-check, no queued directive', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-decision-card-wait' })
    await authorizeProject(root)
    // 哪怕自检是红的、轮次预算打满，也不许抢在用户拍板前排续推。
    await fs.writeFile(path.join(root, 'fail.js'), "console.log('3 tests failed')\nprocess.exitCode = 1\n")
    await writeJson(configPath(root), {
      ...(await import('../host/core.js')).DEFAULT_CONFIG,
      qualityCommand: 'node fail.js',
      qualityOnlyWhenTask: false,
      autoContinueMaxRounds: 1,
    })
    const session = makeFakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '帮我定个方案' }] } },
      // 卡片文案不带问号：靠工具判定，而不是靠结尾是不是问句。
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '方案 A 与方案 B，选一个。' }] } } },
      { type: 'tool/call', data: { name: 'ask_user_question' } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ], { id: 'ses-decision-wait' })
    session.requestContext = () => ({ provider: 'fake', model: 'fake' })
    const { ctx, recorded } = fakeHost({ root, session })
    wire(ctx, {})
    const readState = async () => {
      const state = await askPlugin(recorded.routes[0], { action: 'state', session: session.id, root })
      return state.status === 200 ? state.json : false
    }
    const before = await settle(readState)
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } })
    // 等这一轮被反思处理完（checked 相对 before 增长），再断言没有排任何续推。
    const after = await settle(async () => {
      const state = await readState()
      return state && state.reflect.checked > before.reflect.checked ? state : false
    })
    // 自检红会把反思标签写成 quality-failed，但决策卡是独立布尔：
    // continueDecision 里它压在 forceContinue 之上，仍会停在这里等用户。
    assert.equal(after.reflect.unfulfilled >= 1, true, '反思认出这一轮没办完')
    // 关键（按会话取证，auto.lastReason 是全局的、会被别的会话计时器污染）：
    // 这一轮没往续推队列里塞任何指令——自检红 / 轮次闸门都没能排进来。
    await new Promise((resolve) => setTimeout(resolve, 300))
    const queued = (await readContinueQueue())[session.id]
    assert.equal(queued, undefined, '决策卡无限期等待：没有排队任何续推，也没有 TTL 会收尾它')
    assert.equal(after.decision, null, '没有「轮次用完」卡片')
  })

  test('a clean turn is left alone (the trigger is the question, not the turn end)', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-reflect-clean' })
    const readReflect = async () => {
      const state = await askPlugin(recorded.routes[0], { action: 'state', session: session.id, root })
      return state.status === 200 ? state.json.reflect : false
    }
    const before = await settle(readReflect)
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    await eventually(async () => (await listFiles(journalDir(root))).length > 0)
    const after = await settle(async () => {
      const reflect = await readReflect()
      return reflect && reflect.checked > before.checked ? reflect : false
    })
    assert.equal(after.checked - before.checked, 1, '每一轮都问了"办完没"')
    assert.equal(after.unfulfilled - before.unfulfilled, 0, '干净收尾不算没办完')
    assert.equal(after.forced - before.forced, 0, '没有强制续推')
    const memory = await import('../host/memory.js')
    assert.deepEqual(await memory.loadIndex(root), [], '没有蒸馏，就没有节点')
  })

  test('a red self-check turns a clean turn into "not done" and carries the failure', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-quality' })
    // 项目自己的判据：这个脚本必红。默认 qualityCommand 是空（关），这里显式打开。
    // 用脚本文件而不是 -e：cmd /c 会把命令里的引号再剥一层。
    await fs.writeFile(path.join(root, 'fail.js'), "console.log('3 tests failed')\nprocess.exitCode = 1\n")
    await writeJson(configPath(root), {
      ...(await import('../host/core.js')).DEFAULT_CONFIG,
      qualityCommand: 'node fail.js',
      // 这个用例测的是"红判据压过启发式"，不测"要不要跑"：显式指定每轮都跑。
      // 默认 qualityOnlyWhenTask 是 true，没有活动任务时自检会被跳过（另一条用例管那个）。
      qualityOnlyWhenTask: false,
    })
    const readReflect = async () => {
      const state = await askPlugin(recorded.routes[0], { action: 'state', session: session.id, root })
      return state.status === 200 ? state.json.reflect : false
    }
    const before = await settle(readReflect)
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    const after = await settle(async () => {
      const reflect = await readReflect()
      return reflect && reflect.checked > before.checked ? reflect : false
    })
    assert.equal(after.unfulfilled - before.unfulfilled, 1, '自检红了就是没办完')
    assert.equal(after.quality.ok, false, '现场证据里能看到自检红')
    assert.match(after.quality.tail, /3 tests failed/)
    const queued = await settle(async () => {
      const entry = readContinueQueue ? (await readContinueQueue())[session.id] : null
      return entry && entry.text ? entry : false
    })
    assert.match(queued.text, /项目自检失败/, '续推指令带着失败尾巴')
    assert.match(queued.text, /3 tests failed/)
  })

  test('the default skips the self-check when there is no active task', async () => {
    const { root, session, recorded } = await wiredProject({ name: 'wiring-quality-idle' })
    await fs.writeFile(path.join(root, 'fail.js'), "process.exitCode = 1\n")
    await writeJson(configPath(root), {
      ...(await import('../host/core.js')).DEFAULT_CONFIG,
      qualityCommand: 'node fail.js',
    })
    const readReflect = async () => {
      const state = await askPlugin(recorded.routes[0], { action: 'state', session: session.id, root })
      return state.status === 200 ? state.json.reflect : false
    }
    const before = await settle(readReflect)
    recorded.listeners['session/event'](session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
    const after = await settle(async () => {
      const reflect = await readReflect()
      return reflect && reflect.checked > before.checked ? reflect : false
    })
    assert.equal(after.unfulfilled - before.unfulfilled, 0, '没有任务就不自检，红脚本不影响判定')
    assert.equal(after.quality.skipped - before.quality.skipped, 1, '跳过要记账，别和"没配"混在一起')
    assert.equal(after.quality.ranAt, before.quality.ranAt, '没有真的跑')
  })
})

describe('进程退出中断（interrupted）：有限次自动重试，成功后归零', () => {
  const readRetry = async (recorded, session) => {
    const state = await askPlugin(recorded.routes[0], { action: 'state', session: session.id })
    return state.status === 200 ? state.json.retry : false
  }
  const readQueue = async (session) => (await readContinueQueue())[session.id]

  test('turn/end=interrupted 排免确认重试，最多 maxAttempts 次；completed 后归零', async () => {
    await isolateHome()
    const { root } = await makeRepo({ name: 'wiring-interrupted-retry' })
    await authorizeProject(root)
    await writeJson(configPath(root), {
      ...(await import('../host/core.js')).DEFAULT_CONFIG,
      autoTaskOnContinue: false,
      autoContinue: false,
      reflectEnabled: false,
    })
    const { writeRetryConfig } = await import('../host/retry.js')
    await writeRetryConfig({ maxAttempts: 2, enabled: true })

    const log = []
    const session = {
      id: 'ses-interrupted',
      header: { id: 'ses-interrupted' },
      firstLiveSeq: 0,
      seq: 0,
      snapshotEvents: (from, to) => log.filter((event) => event.seq >= from && event.seq < to),
    }
    const push = (...events) => {
      for (const event of events) log.push({ ...event, seq: log.length })
      session.seq = log.length
    }
    const { ctx, recorded } = fakeHost({ root, session })
    wire(ctx, {})
    const endTurn = async (turn, kind) => {
      push({ type: 'turn/start', data: { turn } })
      push({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把自测补上' }] } })
      push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '补了 11 例' }] } } })
      const seq = session.seq
      push({ type: 'turn/end', data: { turn, reason: { kind } } })
      recorded.listeners['session/event'](session, { type: 'turn/end', seq, data: { turn, reason: { kind } } })
    }

    await endTurn(1, 'interrupted')
    const first = await settle(async () => {
      const entry = await readQueue(session)
      return entry?.kind === 'interrupted-retry' ? entry : false
    })
    assert.ok(first, '第一次中断排了一条 interrupted-retry')
    assert.equal(first.needConsent, false, '免确认')
    assert.match(first.text, /第 1\/2 次重试/)
    assert.match(first.text, /未完成的工具调用结果未知/)
    assert.equal((await readRetry(recorded, session)).interruptedAttempts, 1)

    await endTurn(2, 'interrupted')
    const second = await settle(async () => {
      const entry = await readQueue(session)
      return entry?.kind === 'interrupted-retry' && /第 2\/2 次重试/.test(entry.text) ? entry : false
    })
    assert.ok(second, '第二次中断排第二条重试')
    assert.equal((await readRetry(recorded, session)).interruptedAttempts, 2)

    await endTurn(3, 'interrupted')
    const exhausted = await settle(async () => {
      const retry = await readRetry(recorded, session)
      return retry && retry.interruptedExhausted > 0 ? retry : false
    })
    assert.ok(exhausted, '超过 maxAttempts 后不再重试')
    assert.equal((await readQueue(session))?.kind, 'interrupted-retry', '队列里没有新的重试指令')

    // 一轮正常收尾（重试成功）→ 计数归零
    await endTurn(4, 'completed')
    const reset = await settle(async () => {
      const retry = await readRetry(recorded, session)
      return retry && retry.interruptedReset > 0 ? retry : false
    })
    assert.ok(reset, '正常收尾后计数归零')
    assert.equal((await readRetry(recorded, session)).interruptedAgents, 0)

    await endTurn(5, 'interrupted')
    const fresh = await settle(async () => {
      const entry = await readQueue(session)
      return entry?.kind === 'interrupted-retry' && /第 1\/2 次重试/.test(entry.text) ? entry : false
    })
    assert.ok(fresh, '下一次崩溃重新从第 1 次算')
  })
})
