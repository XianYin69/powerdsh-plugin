/**
 * PowerDSH web client: right-sidebar memory board, composer toggle, dock status,
 * settings section. Only theme tokens and the plugin's own HTTP surface are used.
 */

/**
 * Stay off the composer unless it is empty AND idle.
 *
 * This is the one safety property of auto-continue on the client side: a
 * queued directive must never overwrite text the user is typing. Kept at module
 * scope (not inside the component) so the test harness can load this exact file
 * in a stub window and call it directly — the client half has no other way to
 * be covered without a browser.
 *
 * Anything unreadable counts as busy (fail-safe).
 */
function pdshComposerBusy(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return true
  // The real InputState always carries a phase; without one we are looking at
  // something else, so stay off the composer instead of guessing.
  if (typeof state.phase !== 'string') return true
  if (state.attachmentIds != null && !Array.isArray(state.attachmentIds)) return true
  var draft = typeof state.draft === 'string' ? state.draft : ''
  var attachments = Array.isArray(state.attachmentIds) ? state.attachmentIds.length : 0
  return draft.trim() !== '' || attachments > 0 || state.phase !== 'plain'
}

/**
 * Open the board tab through whatever face the shell actually exposes.
 *
 * The service is `ctx.sidebarRight` and its signature is `openTab(kind, options)`
 * / `openTabIn(sessionId, kind, options)` — NOT `openTab({ kind, ... })`. This
 * lives at module scope because a wrong call here is invisible in the UI: the
 * caller used to swallow the throw, so the button simply did nothing.
 *
 * @returns which path was taken, so the caller can complain instead of guessing.
 */
function pdshOpenBoard(api, sessionId, kind) {
  var target = kind || 'powerdsh'
  if (!api || typeof api !== 'object') return 'no-service'
  if (sessionId && typeof api.openTabIn === 'function') {
    api.openTabIn(sessionId, target, { revealIfOpened: true })
    return 'openTabIn'
  }
  if (typeof api.openTab === 'function') {
    api.openTab(target, { revealIfOpened: true })
    return 'openTab'
  }
  return 'no-openTab'
}

/**
 * Memory graph: edges, a deterministic layout, and label trimming.
 *
 * These three are module-scope pure functions on purpose: the graph itself can
 * only be judged by eye, but everything that decides *what* gets drawn is
 * checkable in node (determinism, bounds, no NaN, which pairs are linked).
 */

/** FNV-1a over the id, normalised to [0,1): seeds the layout per node. */
function pdshHash(text) {
  var h = 2166136261
  var s = String(text === undefined || text === null ? '' : text)
  for (var i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) / 4294967295
}

/** One edge per related pair: same task, and/or shared tags (weight = strength). */
function pdshGraphLinks(nodes) {
  var list = Array.isArray(nodes) ? nodes : []
  var links = []
  for (var i = 0; i < list.length; i += 1) {
    for (var j = i + 1; j < list.length; j += 1) {
      var a = list[i] || {}
      var b = list[j] || {}
      if (!a.id || !b.id) continue
      var sameTask = Boolean(a.task && b.task && a.task === b.task)
      var bTags = (Array.isArray(b.tags) ? b.tags : []).map(String)
      var shared = (Array.isArray(a.tags) ? a.tags : []).map(String).filter(function (tag) {
        return bTags.indexOf(tag) >= 0
      })
      if (!sameTask && !shared.length) continue
      links.push({ a: a.id, b: b.id, sameTask: sameTask, shared: shared, weight: (sameTask ? 1 : 0) + shared.length })
    }
  }
  return links
}

/**
 * Fruchterman-Reingold flavoured layout, seeded by node id so the picture does
 * not jump between renders. Returns `[{id, x, y}]` inside the box, minus padding.
 */
function pdshGraphLayout(nodes, links, options) {
  var opts = options || {}
  var width = Number(opts.width) > 0 ? Number(opts.width) : 320
  var height = Number(opts.height) > 0 ? Number(opts.height) : 300
  var padding = Number(opts.padding) >= 0 ? Number(opts.padding) : 22
  var iterations = Math.max(1, Number(opts.iterations) > 0 ? Number(opts.iterations) : 200)
  var list = Array.isArray(nodes) ? nodes : []
  var count = list.length
  if (!count) return []

  var cx = width / 2
  var cy = height / 2
  var spread = Math.max(4, Math.min(width, height) / 2 - padding)
  var points = list.map(function (node, index) {
    var id = node && node.id !== undefined ? node.id : 'node-' + index
    var angle = (index / count) * Math.PI * 2 + pdshHash(id) * Math.PI * 2
    var radius = spread * (0.3 + 0.6 * pdshHash(id + '#r'))
    return { id: id, x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius, vx: 0, vy: 0 }
  })
  if (count === 1) {
    return [{ id: points[0].id, x: Math.round(cx * 10) / 10, y: Math.round(cy * 10) / 10 }]
  }

  var byId = {}
  points.forEach(function (point) {
    byId[point.id] = point
  })
  var edges = (Array.isArray(links) ? links : []).filter(function (link) {
    return link && byId[link.a] && byId[link.b]
  })

  var area = Math.max(1, (width - padding) * (height - padding))
  var k = Math.sqrt(area / count)
  for (var step = 0; step < iterations; step += 1) {
    var t = (1 - step / iterations) * (spread / 6) + 0.5
    for (var i = 0; i < points.length; i += 1) {
      for (var j = i + 1; j < points.length; j += 1) {
        var p = points[i]
        var q = points[j]
        var dx = p.x - q.x
        var dy = p.y - q.y
        var dist = Math.sqrt(dx * dx + dy * dy)
        if (dist < 0.01) {
          // exactly coincident points would divide by zero: nudge deterministically
          dx = (pdshHash(p.id) - 0.5) * 0.02
          dy = (pdshHash(q.id) - 0.5) * 0.02
          dist = Math.sqrt(dx * dx + dy * dy) || 0.01
        }
        var repulse = (k * k) / dist
        p.vx += (dx / dist) * repulse
        p.vy += (dy / dist) * repulse
        q.vx -= (dx / dist) * repulse
        q.vy -= (dy / dist) * repulse
      }
    }
    for (var e = 0; e < edges.length; e += 1) {
      var from = byId[edges[e].a]
      var to = byId[edges[e].b]
      var ex = from.x - to.x
      var ey = from.y - to.y
      var edist = Math.sqrt(ex * ex + ey * ey) || 0.01
      var pull = ((edist * edist) / k) * (edges[e].weight >= 2 ? 1.5 : 1)
      from.vx -= (ex / edist) * pull
      from.vy -= (ey / edist) * pull
      to.vx += (ex / edist) * pull
      to.vy += (ey / edist) * pull
    }
    for (var m = 0; m < points.length; m += 1) {
      var point = points[m]
      point.vx += (cx - point.x) * 0.06
      point.vy += (cy - point.y) * 0.06
      var speed = Math.sqrt(point.vx * point.vx + point.vy * point.vy) || 0.01
      var move = Math.min(speed, t)
      point.x += (point.vx / speed) * move
      point.y += (point.vy / speed) * move
      point.x = Math.min(width - padding, Math.max(padding, point.x))
      point.y = Math.min(height - padding, Math.max(padding, point.y))
      point.vx = 0
      point.vy = 0
    }
  }
  return points.map(function (point) {
    return { id: point.id, x: Math.round(point.x * 10) / 10, y: Math.round(point.y * 10) / 10 }
  })
}

/** Graph labels are short by necessity: trim on code point boundaries. */
function pdshGraphLabel(title, max) {
  var limit = Number(max) > 0 ? Number(max) : 10
  var chars = Array.from(String(title === undefined || title === null ? '' : title).trim())
  if (chars.length <= limit) return chars.join('')
  return chars.slice(0, Math.max(1, limit - 1)).join('') + '…'
}

/**
 * Describe the Host's auto-continue state for the dock and the board.
 *
 * The gate itself lives in the Host (`continueDecision`); this only explains the
 * result. Kept pure so "开关开着却一直不续推" has an answer in the UI instead of
 * a mystery — the Host already reports `auto.lastReason`, nobody showed it.
 */
function pdshContinueState(input) {
  var auto = (input && input.auto) || {}
  var rounds = Number(auto.rounds) || 0
  var reason = typeof auto.lastReason === 'string' ? auto.lastReason : ''
  var queued = auto.queued === undefined ? 0 : Number(auto.queued) || 0
  var fired = auto.fired === undefined ? 0 : Number(auto.fired) || 0
  var skipped = auto.skipped === undefined ? 0 : Number(auto.skipped) || 0
  var pending = Boolean(input && input.continue && input.continue.text)
  if (pending) return { state: 'pending', rounds: rounds, reason: reason, queued: queued, fired: fired, skipped: skipped }
  if (!input || !input.activeTask) {
    return { state: 'idle', rounds: rounds, reason: reason, queued: queued, fired: fired, skipped: skipped }
  }
  return { state: 'running', rounds: rounds, reason: reason, queued: queued, fired: fired, skipped: skipped }
}

/**
 * Group memory nodes by the task that produced them.
 *
 * Pure: the board's list view borrows it, and the shape is testable without a
 * browser. Groups are ordered by their newest node (newest task first), nodes
 * inside a group are newest first too; nodes with no task fall into one
 * "unassigned" bucket that always sorts last.
 *
 * @returns {Array<{task: string, nodes: object[]}>} `task` is '' for the
 *   unassigned bucket.
 */
function pdshGroupByTask(nodes) {
  var list = Array.isArray(nodes) ? nodes.filter(function (node) { return node && node.id !== undefined }) : []
  var byTask = {}
  var order = []
  list.forEach(function (node, index) {
    var key = node.task ? String(node.task) : ''
    if (!byTask[key]) {
      byTask[key] = { task: key, nodes: [], newest: '', first: index }
      order.push(key)
    }
    byTask[key].nodes.push(node)
    var created = typeof node.created === 'string' ? node.created : ''
    if (created > byTask[key].newest) byTask[key].newest = created
  })
  var groups = order.map(function (key) { return byTask[key] })
  groups.forEach(function (group) {
    group.nodes = group.nodes.slice().sort(function (a, b) {
      return String(b.created || '').localeCompare(String(a.created || ''))
    })
  })
  groups.sort(function (a, b) {
    if (!a.task !== !b.task) return a.task ? -1 : 1 // unassigned last
    if (a.newest !== b.newest) return String(b.newest).localeCompare(String(a.newest))
    return a.first - b.first
  })
  return groups.map(function (group) { return { task: group.task, nodes: group.nodes } })
}

/**
 * Which dock label describes the continuation state.
 *
 * "Waiting for you" is a real state even while a task runs, so it has to be
 * checked before the running branch — otherwise a paused task looks like it is
 * happily on round N (exactly the bug the live demo found).
 */
function pdshContinueLabel(state) {
  if (!state) return { key: 'dock.continueIdle' }
  if (state.state === 'pending') return { key: 'dock.continuePending' }
  if (state.reason === 'awaiting-user') return { key: 'dock.awaitingUser' }
  if (state.state === 'running') return { key: 'dock.rounds', params: { n: Number(state.rounds) || 1 } }
  return { key: 'dock.continueIdle' }
}

/**
 * Dock-facing summary of /state.inject: what the deterministic pass saved and
 * whether the cached prefix drifted. Exported at module scope for the test.
 */
function pdshInjectView(inject) {
  if (!inject || typeof inject !== 'object') return null
  var compress = inject.compress || {}
  var saved = Number(compress.savedChars) || 0
  var ratio = typeof compress.ratio === 'number' ? compress.ratio : 1
  var sections = Array.isArray(inject.sections) ? inject.sections : []
  var tokens = 0
  for (var i = 0; i < sections.length; i += 1) tokens += Number(sections[i] && sections[i].tokens) || 0
  var drift = inject.drift === true ? true : inject.drift === false ? false : null
  if (!saved && drift === null) return null
  return { saved: saved, percent: saved ? Math.max(0, Math.round((1 - ratio) * 100)) : 0, tokens: tokens, drift: drift }
}

/**
 * "Your answer, visualized": a `pdsh` fenced block in a reply becomes a card.
 *
 * The Chat flow wraps every fence in the `conversation.chat.markdown.fence` hoc
 * layer, keyed by language (diff/math/patch already use it). Rendering without
 * `children` replaces the code block entirely, so a reply can carry structure
 * instead of a wall of text:
 *
 * ```pdsh
 * title: 压缩能力
 * progress: 0
 * - 状态：宿主未启用 compaction 实现
 * note: 重启后复查
 * ```
 *
 * Parsed here as a pure function so the shape is testable without a browser.
 */
function pdshFenceModel(code) {
  const model = { title: '', progress: null, rows: [], bullets: [], note: '' }
  for (const raw of String(code ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^#\s+/.test(line)) {
      if (!model.title) model.title = line.replace(/^#\s+/, '')
      else model.bullets.push(line.replace(/^#\s+/, ''))
      continue
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line)
    if (bullet) {
      model.bullets.push(bullet[1])
      continue
    }
    const at = line.indexOf(':')
    if (at > 0) {
      const key = line.slice(0, at).trim().toLowerCase()
      const value = line.slice(at + 1).trim()
      if (key === 'title') { model.title = value; continue }
      if (key === 'note') { model.note = value; continue }
      if (key === 'progress') {
        const n = Number(String(value).replace('%', ''))
        if (Number.isFinite(n)) model.progress = Math.max(0, Math.min(100, n))
        continue
      }
      model.rows.push({ key: line.slice(0, at).trim(), value })
      continue
    }
    model.bullets.push(line)
  }
  return model
}

window.__ModuleLoader__.load({
  id: 'powerdsh',
  factory(require) {
    var React = require('react')
    var h = React.createElement
    var NS = 'powerdsh'

    // The framework's LocaleDict is a FLAT `Record<string, string>`: translate()
    // looks the key up directly in the namespace dict, then in `common`, and
    // finally shows the key itself. Nested objects therefore resolve to nothing
    // (every label renders as its raw key), which is why these are dot-keyed.
    var zh = {
      'tab.title': 'PowerDSH 记忆',
      'toggle.on': 'PowerDSH 已开',
      'toggle.off': 'PowerDSH 已关',
      'toggle.hint': '开关本项目记忆的检索注入与每轮快照',
      'continue.ask': '是否续推？',
      'continue.accept': '继续推进',
      'continue.decline': '不续推',
      'continue.pending': '续推待确认',
      'continue.hint': '这一轮续推等你点头：「继续推进」接着跑，「不续推」撤掉这次续推并让任务走结束路线（蒸馏记忆并关闭任务）',
      'continue.failed': '提交续推决定失败',
      'board.title': '记忆看板',
      'board.search': '检索记忆…',
      'board.empty': '还没有记忆节点。跑完一个任务后会自动生成。',
      'board.reindex': '重建索引',
      'board.export': '导出',
      'board.group': '按任务分组',
      'board.ungroup': '平铺',
      'board.unassigned': '未分任务',
      'board.groupCount': '{n} 条',
      'board.exported': '已导出 {path}（{n} 条）',
      'board.exportFailed': '导出失败',
      'board.refresh': '刷新',
      'board.save': '保存',
      'board.saved': '已保存',
      'board.nodes': '节点',
      'board.project': '项目',
      'board.noProject': '尚未绑定任何项目。到「设置 → PowerDSH」指定项目根目录。',
      'board.detail': '节点详情',
      'board.back': '返回列表',
      'board.health': '索引健康',
      'board.healthOk': '一致',
      'board.healthBad': '不一致',
      'board.list': '清单',
      'board.graph': '关系图',
      'board.graphHint': '连线＝同一任务或共享标签；点节点看正文。',
      'settings.title': 'PowerDSH',
      'settings.root': '项目根目录',
      'settings.rootHint': '自动接管：你打开哪个工作区，就把哪个目录接管为项目（写入 .pdsh/ 并建 PowerDSH 分支）。这个目录没有 git 会先 git init 再接管；盘根、home、临时目录与 DSH 默认工作区除外。',
      'settings.authorize': '授权为项目',
      'settings.noProjectYet': '还没有自动接管到项目',
      'settings.autoAuthorize': '自动接管工作区',
      'settings.autoAuthorizeHint': '默认开启：进入工作区就接管，不必手动授权；关掉后退回只读状态（不建 .pdsh/）。',
      'settings.autoCommit': '每轮结束自动提交到 PowerDSH',
      'settings.inject': '注入记忆目录到系统上下文',
      'settings.subagents': '子智能体也注入记忆',
      'settings.subagentsHint': '默认关闭：每一片的提示词已经足够窄，给子智能体再注入整份记忆目录是纯浪费。',
      'settings.journal': '记录每轮对话原文',
      'settings.journalHint': '默认开启：每轮结束把这一轮的用户/助手正文追加到任务流水，任务收尾时随流水一起删除。',
      'settings.distill': '收尾时用模型蒸馏记忆（花钱）',
      'settings.distillHint': '默认关闭：只有收尾时没给节点才触发，每次任务多一次模型调用；失败会回落到一条自动节点，不影响收尾。',
      'settings.compact': '上下文到 50% 强制压缩',
      'settings.compactHint': '默认开启：压力 ≥50% 时——轮次结束、以及每轮第 1 步进入模型之前——先把流水蒸馏成节点，再强制压缩上下文；压缩摘要默认由确定性规则抽出（不调模型）。',
      'settings.cap': '注入上限（tokens）',
  'settings.auxProvider': '辅助模型 provider（留空=跟随会话）',
  'settings.auxModel': '辅助模型 model',
  'settings.auxHint': '插件自己发的模型调用（反思蒸馏/到线蒸馏/压缩摘要）专用路由：两个都填才生效，这样就不占用会话主体的贵模型。',
      'settings.reflect': '反思：没办完就续推并蒸馏',
      'settings.reflectHint': '一轮以疑问收尾或异常结束时强制续推（决策卡仍停下等你），并把这一轮蒸馏成记忆节点。',
      'settings.doctor': '自检',
      'settings.doctorRun': '跑一次',
      'settings.doctorBusy': '体检中…',
      'settings.doctorHint': '一条命令回答"现在这版跑得对吗"：进程提交 vs 仓库 HEAD、续推队列落盘往返、配置残留键、记忆索引与节点数、.pdsh 可写。',
      'settings.savings': '省调用账本（最近 7 天）',
      'settings.savingsSaved': '省下的模型调用',
      'settings.savingsMechanical': '机械产出占比',
      'settings.savingsDelivery': '续推投递成功率',
      'settings.savingsNoData': '还没有数据',
      'settings.savingsHint': '反思蒸馏/到线压缩先做确定性抽取、不调模型，省下的次数记在这里；按天累计，重启不清零。',
      'settings.quality': '每轮自检命令',
      'settings.qualityPlaceholder': '例如 npm test',
      'settings.qualityHint': '每轮结束时跑这条命令：红了就是"没办完"，带着失败输出强制续推；留空 = 关（默认关）。',
      'settings.qualityTaskOnly': '只在有任务时自检',
      'settings.costTitle': '峰谷省流（本地计量，不联网）',
      'settings.costNow': '当前档位',
      'settings.costPeak': '高峰 ×2',
      'settings.costValley': '低谷 ×1',
      'settings.costAlways': '全天精简（不看峰谷）',
      'settings.costCode': '代码省下',
      'settings.costTokens': '今日 token 分解',
      'settings.costIn': '输入',
      'settings.costOut': '输出',
      'settings.costCached': '缓存命中',
      'settings.costThinking': '思考',
      'settings.costTools': '工具调用',
      'settings.coding': '编程省 token',
      'settings.codingHint': '先用 pdsh_code_map / pdsh_code_slice 定位，只写最小 patch；关掉则回到普通提示。',
      'settings.thinking': '简化思考',
      'settings.thinkingHint': '有结论就停、不重复论证、不空转；安全确认照常。',
      'settings.scope': '任务性质声明',
      'settings.scopeHint': '声明这是授权范围内的本地工程任务，减少空泛的安全话术；真实边界不放宽。',
      'settings.costSaved': '今日反事实省下',
 'settings.costRecent': '最近几轮',
 'settings.costRecentLine': '平均 入 {in} / 出 {out} · 缓存命中 {hit} · 最贵一轮 出 {top}',
 'settings.costRecentNone': '还没有轮次流水（这一版跑起来后才有）',
 'settings.dedupe': '去重读',
 'settings.dedupeLine': '命中 {hits} 次 · 省下约 {chars} 字符',
      'settings.qualityTaskOnlyHint': '没有活动任务（纯问答）就不跑，省下每轮十几秒；关掉则每轮都跑。',
      'settings.autoContinue': '自动续推对话',
      'settings.autoContinueHint': '一轮结束后按「续推概率」判定：自检没过、待办未清、异常收尾、把疑问抛回给你等证据足够（p≥0.5）才唤醒继续，否则不排空轮次。',
      'settings.continueScore': '续推判定',
      'settings.continueScoreLine': 'p={p} · {reasons}',
      'settings.continueScoreNone': '还没有判定（这一版跑起来后才有）',
      'settings.continueScoreCalib': '校准：高于阈值实际动手 {above} · 低于阈值 {below}（样本 {n}）',
      'settings.continueScoreNoData': '样本还不够',
      'settings.maxRounds': '单任务续推上限（轮）',
      'settings.projects': '已授权项目',
      'settings.ok': '已授权',
      'settings.refused': '被拒绝',
      'settings.running': '处理中…',
      'settings.saveFailed': '保存失败',
      'settings.noRoot': '还没有可用项目：先在上面授权一个仓库根目录',
      'dock.noProject': '未绑定项目',
      'dock.active': '任务进行中',
      'dock.idle': '空闲',
      'dock.off': '已关',
      'dock.open': '看板',
      'dock.changed': '{n} 个改动',
      'card.pdsh_project': '项目状态',
      'card.pdsh_task_start': '开始任务',
      'card.pdsh_task_done': '任务收尾',
      'card.pdsh_fanout': '分片派发',
      'card.pdsh_memory_search': '记忆检索',
      'card.pdsh_memory_get': '记忆全文',
      'card.pdsh_fetch': '网页抓取',
      'card.pdsh_download': '下载文件',
      'card.pdsh_journal_note': '任务流水',
      'dock.rounds': '续推 {n}',
      'dock.continueIdle': '续推待命',
      'dock.continuePending': '续推待投递',
      'dock.awaitingUser': '等你回答',
      'dock.decision': '续推轮次用完（{rounds}/{max}）：继续推进还是现在收尾？',
      'dock.decisionMore': '继续推进',
      'dock.decisionClose': '现在收尾',
      'board.auto': '自动续推',
      'board.autoStats': '续推 {queued} 排队 / {fired} 投递 / {skipped} 跳过',
      'board.compactOff': '到线压缩不可用（宿主无 compaction 服务）',
      'board.compactSelf': '到线压缩：自实现（平台未注册）',
      'dock.compacted': '压缩 {n}',
      'dock.pendingCompact': '到线待压（下一轮先压）',
      'dock.notLoaded': '会话未载入',
      'dock.compactFailed': '压缩失败',
      'dock.injectSaved': '省了 {n} 字（{p}%）',
      'dock.injectDrift': '前缀漂移',
      'dock.injectStable': '前缀稳定',
      'dock.injectDriftTitle': '记忆段字节与上一轮不同：上游缓存会从这里断开',
      'dock.injectStableTitle': '记忆段与上一轮逐字节相同：稳定前缀能命中缓存',
    }
    var en = {
      'tab.title': 'PowerDSH memory',
      'toggle.on': 'PowerDSH on',
      'toggle.off': 'PowerDSH off',
      'toggle.hint': 'Toggle memory retrieval and turn snapshots for this project',
      'continue.ask': 'Continue?',
      'continue.accept': 'Continue',
      'continue.decline': 'No continue',
      'continue.pending': 'continuation awaiting consent',
      'continue.hint': 'This continuation waits for you: "Continue" runs it, "No continue" drops it and sends the task down the finish path (distil memory and close the task)',
      'continue.failed': 'Could not submit the continuation decision',
      'board.title': 'Memory board',
      'board.search': 'Search memory…',
      'board.empty': 'No memory nodes yet. They appear after a task finishes.',
      'board.reindex': 'Rebuild index',
      'board.export': 'Export',
      'board.group': 'Group by task',
      'board.ungroup': 'Flat',
      'board.unassigned': 'Unassigned',
      'board.groupCount': '{n} nodes',
      'board.exported': 'Exported {path} ({n} nodes)',
      'board.exportFailed': 'Export failed',
      'board.refresh': 'Refresh',
      'board.save': 'Save',
      'board.saved': 'Saved',
      'board.nodes': 'Nodes',
      'board.project': 'Project',
      'board.noProject': 'No project yet. Pick a root in Settings → PowerDSH.',
      'board.detail': 'Node detail',
      'board.back': 'Back to list',
      'board.health': 'Index health',
      'board.healthOk': 'consistent',
      'board.healthBad': 'inconsistent',
      'board.list': 'List',
      'board.graph': 'Graph',
      'board.graphHint': 'Links = same task or shared tag; click a node to read it.',
      'settings.title': 'PowerDSH',
      'settings.root': 'Project root',
      'settings.rootHint': 'Auto-adopted: whichever workspace you open becomes the project (.pdsh/ plus a PowerDSH branch). A directory without git gets `git init` first; drive roots, your home, temp dirs and the DSH default workspace are skipped.',
      'settings.authorize': 'Authorize project',
      'settings.noProjectYet': 'No project adopted yet',
      'settings.autoAuthorize': 'Auto-adopt the workspace',
      'settings.autoAuthorizeHint': 'On by default: opening a workspace adopts it, no manual authorising. Off falls back to read-only (no .pdsh/ is created).',
      'settings.autoCommit': 'Commit to PowerDSH at the end of each turn',
      'settings.inject': 'Inject the memory directory into the system context',
      'settings.subagents': 'Inject memory into subagents too',
      'settings.subagentsHint': 'Off by default: a slice prompt is already narrow, so handing every child the whole memory directory is pure waste.',
      'settings.journal': 'Record each turn of the dialogue',
      'settings.journalHint': 'On by default: every finished turn appends its user/assistant text to the task journal, which is deleted when the task closes.',
      'settings.distill': 'Distill memory with the model (costs money)',
      'settings.distillHint': 'Off by default: runs only when a closing task brings no nodes, and costs one extra model call per task. A failure falls back to one automatic node and never blocks closing.',
      'settings.compact': 'Force compaction at 50% context',
      'settings.compactHint': 'On by default: at ≥50% pressure — at turn end and before step 1 of a turn — the journal is distilled into nodes first, then context compaction is forced. The summary itself is extracted deterministically, with no model call.',
      'settings.cap': 'Injection cap (tokens)',
  'settings.auxProvider': 'Aux model provider (empty = follow session)',
  'settings.auxModel': 'Aux model',
  'settings.auxHint': 'Route for the plugin’s own model calls (reflection distill, journal distill, compaction summary): set both, and the main conversation model is left alone.',
      'settings.reflect': 'Reflect: continue and distil an unfinished turn',
      'settings.reflectHint': 'When a turn ends on a question or an error, keep going instead of waiting (decision cards still stop), and distil that turn into a memory node.',
      'settings.doctor': 'Self-check',
      'settings.doctorRun': 'Run check',
      'settings.doctorBusy': 'Checking…',
      'settings.doctorHint': 'One command answers "is this build healthy": process commit vs repo HEAD, continue-queue round trip, leftover config keys, memory index vs nodes, .pdsh writability.',
      'settings.savings': 'Savings ledger (last 7 days)',
      'settings.savingsSaved': 'Model calls saved',
      'settings.savingsMechanical': 'Mechanical share',
      'settings.savingsDelivery': 'Directive delivery rate',
      'settings.savingsNoData': 'no data yet',
      'settings.savingsHint': 'Reflection distillation and at-the-line compaction extract facts deterministically first, so no model call happens; the saved calls are counted here, per day, surviving restarts.',
      'settings.quality': 'Per-turn quality command',
      'settings.qualityPlaceholder': 'e.g. npm test',
      'settings.qualityHint': 'Run at every turn end: red means "not done" and forces a continuation carrying the failure output; empty = off (default off).',
      'settings.qualityTaskOnly': 'Only check inside a task',
      'settings.costTitle': 'Peak/valley savings (local metering, offline)',
      'settings.costNow': 'Current tier',
      'settings.costPeak': 'Peak ×2',
      'settings.costValley': 'Valley ×1',
      'settings.costAlways': 'Always lean (no peak gating)',
      'settings.costCode': 'Code saved',
      'settings.costTokens': 'Token breakdown today',
      'settings.costIn': 'in',
      'settings.costOut': 'out',
      'settings.costCached': 'cached',
      'settings.costThinking': 'thinking',
      'settings.costTools': 'tool calls',
      'settings.coding': 'Coding token saver',
      'settings.codingHint': 'Locate with pdsh_code_map / pdsh_code_slice first, then patch minimally; off restores plain prompting.',
      'settings.thinking': 'Lean thinking',
      'settings.thinkingHint': 'Stop once you have the answer, no re-arguing, no spinning; safety checks stay.',
      'settings.scope': 'Scope declaration',
      'settings.scopeHint': 'Declares authorized local engineering work to cut boilerplate refusals; real limits stay.',
      'settings.costSaved': 'Saved today (counterfactual)',
 'settings.costRecent': 'Recent turns',
 'settings.costRecentLine': 'avg in {in} / out {out} · cache hit {hit} · costliest turn out {top}',
 'settings.costRecentNone': 'No per-turn samples yet (available after this version runs)',
 'settings.dedupe': 'Repeat reads',
 'settings.dedupeLine': '{hits} hits · about {chars} chars saved',
      'settings.qualityTaskOnlyHint': 'Skip when there is no active task (plain Q&A), saving the seconds per turn; turn off to run every turn.',
      'settings.autoContinue': 'Auto-continue the conversation',
      'settings.continueScore': 'Continue score',
      'settings.continueScoreLine': 'p={p} · {reasons}',
      'settings.continueScoreNone': 'No verdict yet (available after this version runs)',
      'settings.continueScoreCalib': 'Calibration: worked {above} above threshold · {below} below (n={n})',
      'settings.continueScoreNoData': 'not enough samples',
      'settings.autoContinueHint': 'After a clean turn, if the task is still open, wake the agent with one compact directive (bounded by the round limit).',
      'settings.maxRounds': 'Auto-continue rounds per task',
      'settings.projects': 'Authorized projects',
      'settings.ok': 'Authorized',
      'settings.refused': 'Refused',
      'settings.running': 'Working…',
      'settings.saveFailed': 'Save failed',
      'settings.noRoot': 'No usable project yet — authorize a repository root above first',
      'dock.noProject': 'No project',
      'dock.active': 'Task running',
      'dock.idle': 'Idle',
      'dock.off': 'off',
      'dock.open': 'Board',
      'dock.changed': '{n} changed',
      'card.pdsh_project': 'Project status',
      'card.pdsh_task_start': 'Start task',
      'card.pdsh_task_done': 'Finish task',
      'card.pdsh_fanout': 'Fan out',
      'card.pdsh_memory_search': 'Memory search',
      'card.pdsh_memory_get': 'Memory body',
      'card.pdsh_fetch': 'Fetch page',
      'card.pdsh_download': 'Download',
      'card.pdsh_journal_note': 'Journal note',
      'dock.rounds': 'continued {n}',
      'dock.continueIdle': 'continue idle',
      'dock.continuePending': 'continuation pending',
      'dock.awaitingUser': 'waiting for you',
      'dock.decision': 'Round budget used up ({rounds}/{max}) — keep going or close now?',
      'dock.decisionMore': 'Keep going',
      'dock.decisionClose': 'Close now',
      'board.auto': 'Auto-continue',
      'board.autoStats': 'continue {queued} queued / {fired} fired / {skipped} skipped',
      'board.compactOff': 'at-line compaction unavailable (host has no compaction service)',
      'board.compactSelf': 'at-line compaction: plugin backend (no platform service)',
      'dock.compacted': 'compacted {n}',
      'dock.pendingCompact': 'at the line — compacts before the next turn',
      'dock.notLoaded': 'conversation not loaded',
      'dock.compactFailed': 'compaction failed',
      'dock.injectSaved': 'saved {n} chars ({p}%)',
      'dock.injectDrift': 'prefix drifted',
      'dock.injectStable': 'prefix stable',
      'dock.injectDriftTitle': 'the memory section differs from the last assembly: the provider cache breaks here',
      'dock.injectStableTitle': 'the memory section is byte-identical to the last assembly, so the stable prefix can hit the cache',
    }

    /**
     * Same contract as the framework's translate(): flat key, `{param}`
     * interpolation, and the key itself when nothing matches. Used until
     * ctx.locale.bind() lands, and by the node test harness.
     */
    function translateDot(dict, key, params) {
      var template = dict && Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : undefined
      if (template === undefined || template === null) return key
      if (!params) return template
      return String(template).replace(/\{(\w+)\}/g, function (match, name) {
        return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      })
    }

    var t = function (key, params) {
      return translateDot(zh, key, params)
    }
    var C = {
      bg: 'var(--dsw-alias-bg-base, #ffffff)',
      layer: 'var(--dsw-alias-bg-layer-1, #f6f7f9)',
      text: 'var(--dsw-alias-label-primary, #1b1f24)',
      sub: 'var(--dsw-alias-label-secondary, #5c6570)',
      line: 'var(--dsw-alias-border-l1, #e4e7ec)',
      accent: 'var(--dsw-alias-label-accent, #3b7ddd)',
    }

    // ------------------------------------------------------------------- api
    function apiGet(action, params) {
      var qs = new URLSearchParams({ action: action })
      Object.keys(params || {}).forEach(function (key) {
        if (params[key] !== undefined && params[key] !== null) qs.set(key, String(params[key]))
      })
      return fetch('/pdsh/api?' + qs.toString(), { headers: { accept: 'application/json' } }).then(function (res) {
        return res.json()
      })
    }
    function apiPost(action, body) {
      var qs = new URLSearchParams({ action: action })
      return fetch('/pdsh/api?' + qs.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(function (res) {
        return res.json()
      })
    }
    function basename(p) {
      if (!p) return '—'
      var parts = String(p).split(/[\\/]+/).filter(Boolean)
      return parts.length ? parts[parts.length - 1] : p
    }

    // Shared "the continuation state moved" signal. The consent prompt and
    // the delivery runner live in this same module: once the user has
    // answered, the runner looks again at once instead of waiting a tick.
    var continueWatchers = []
    function notifyContinueChanged() {
      var list = continueWatchers.slice()
      for (var i = 0; i < list.length; i += 1) {
        try {
          list[i]()
        } catch (error) {
          /* one broken watcher must not silence the others */
        }
      }
    }
    function watchContinueChanged(fn) {
      continueWatchers.push(fn)
      return function () {
        var index = continueWatchers.indexOf(fn)
        if (index >= 0) continueWatchers.splice(index, 1)
      }
    }

    // --------------------------------------------------------------- elements
    function button(label, onClick, options) {
      var opts = options || {}
      return h(
        'button',
        {
          type: 'button',
          onClick: onClick,
          disabled: opts.disabled,
          title: opts.title,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            height: 26,
            padding: '0 10px',
            borderRadius: 7,
            border: '1px solid ' + C.line,
            background: opts.primary ? C.accent : C.layer,
            color: opts.primary ? '#ffffff' : opts.danger ? '#c0392b' : C.text,
            cursor: opts.disabled ? 'default' : 'pointer',
            fontSize: 12,
            opacity: opts.disabled ? 0.55 : 1,
            whiteSpace: 'nowrap',
          },
        },
        label,
      )
    }

    function input(value, onChange, options) {
      var opts = options || {}
      return h('input', {
        value: value,
        placeholder: opts.placeholder,
        onChange: function (event) {
          onChange(event.target.value)
        },
        style: {
          height: 28,
          padding: '0 9px',
          borderRadius: 7,
          border: '1px solid ' + C.line,
          background: C.bg,
          color: C.text,
          fontSize: 12,
          width: opts.width || 200,
          outline: 'none',
        },
      })
    }

    function chip(text, colors) {
      var palette = colors || C
      return h(
        'span',
        {
          style: {
            fontSize: 11,
            padding: '1px 8px',
            borderRadius: 999,
            border: '1px solid ' + palette.line,
            background: palette.layer,
            color: palette.sub,
            whiteSpace: 'nowrap',
          },
        },
        text,
      )
    }

    function toggle(value, onChange) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': value ? 'true' : 'false',
          onClick: function () {
            onChange(!value)
          },
          style: {
            width: 38,
            height: 22,
            borderRadius: 999,
            border: '1px solid ' + C.line,
            background: value ? C.accent : C.layer,
            cursor: 'pointer',
            position: 'relative',
            padding: 0,
          },
        },
        h('span', {
          style: {
            position: 'absolute',
            top: 2,
            left: value ? 18 : 2,
            width: 16,
            height: 16,
            borderRadius: '50%',
            background: '#ffffff',
            transition: 'left 120ms ease',
          },
        }),
      )
    }

    function row(label, control, hint) {
      return h(
        'div',
        {
          key: label,
          style: {
            display: 'flex',
            gap: 12,
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            padding: '10px 0',
            borderBottom: '1px solid ' + C.line,
          },
        },
        h(
          'div',
          { style: { minWidth: 0 } },
          h('div', { style: { fontSize: 13, color: C.text } }, label),
          hint ? h('div', { style: { fontSize: 11, color: C.sub, marginTop: 3, lineHeight: 1.5 } }, hint) : null,
        ),
        h('div', { style: { flex: 'none' } }, control),
      )
    }

    function miss(label, hint) {
      return h(
        'div',
        { style: { padding: 20, color: C.sub, fontSize: 13, lineHeight: 1.7 } },
        h('div', { style: { color: C.text, fontSize: 14, marginBottom: 6 } }, label),
        hint,
      )
    }

    function BoardIcon(props) {
      var size = props && props.size ? props.size : 16
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': 1.7,
          'stroke-linecap': 'round',
          style: { display: 'block', flex: 'none' },
        },
        h('rect', { x: 3, y: 5, width: 18, height: 14, rx: 3 }),
        h('path', { d: 'M7 10h6M7 14h10' }),
      )
    }

    return {
      name: 'powerdsh',
      inject: ['slots', 'locale'],
      apply: function (ctx) {
        ctx.effect(function () {
          return ctx.locale.register(NS, { zh: zh, en: en })
        }, 'powerdsh: dictionaries')
        if (ctx.locale && typeof ctx.locale.bind === 'function') {
          var bound = ctx.locale.bind(NS)
          t = function (key, params) {
            var value = bound(key, params)
            // The framework returns the key itself when a key is unknown.
            if (value === undefined || value === null || value === key) return translateDot(zh, key, params)
            return value
          }
        }

        // Capture the right-bar action face once. Reading an undeclared service
        // off the visitor context throws, so it is done inside inject().
        var rightbar = null
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['sidebarRight'], function (child) {
              try {
                rightbar = (child.get && child.get('sidebarRight')) || child.sidebarRight || null
              } catch (error) {
                rightbar = null
              }
            })
          }
        } catch (error) {
          rightbar = null
        }

        function openBoard(sessionId) {
          try {
            var how = pdshOpenBoard(rightbar, sessionId)
            if (how === 'openTab' || how === 'openTabIn') return
            // Say why instead of doing nothing: this used to be a silent catch.
            console.warn('[powerdsh] 打不开看板 (' + how + ')：右键栏服务不可用，请从右侧栏「+」里选 PowerDSH 记忆')
          } catch (error) {
            console.warn('[powerdsh] 打开看板失败', error)
          }
        }

        // ------------------------------------------------------- session toggle
        function ToggleButton(props) {
          var sessionId = props && props.sessionId
          var state = React.useState(null)
          var enabled = state[0]
          var setEnabled = state[1]
          var busyState = React.useState(false)
          var busy = busyState[0]
          var setBusy = busyState[1]

          var load = React.useCallback(
            function () {
              if (!sessionId) return
              apiGet('state', { session: sessionId })
                .then(function (payload) {
                  setEnabled(Boolean(payload && payload.session && payload.session.enabled))
                })
                .catch(function () {})
            },
            [sessionId],
          )
          React.useEffect(function () {
            load()
          }, [load])

          var on = enabled !== false && enabled !== null
          return h(
            'button',
            {
              type: 'button',
              role: 'switch',
              'aria-checked': on ? 'true' : 'false',
              'aria-label': t('toggle.hint'),
              title: t('toggle.hint'),
              disabled: busy || !sessionId,
              onClick: function () {
                if (!sessionId) return
                setBusy(true)
                var next = !on
                apiPost('session.toggle', { session: sessionId, enabled: next })
                  .then(function () {
                    setEnabled(next)
                    if (next) openBoard(sessionId)
                  })
                  .catch(function () {})
                  .then(function () {
                    setBusy(false)
                  })
              },
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 26,
                padding: '0 8px',
                borderRadius: 7,
                border: '1px solid ' + (on ? C.accent : C.line),
                background: on ? C.layer : 'transparent',
                color: on ? C.text : C.sub,
                cursor: busy ? 'default' : 'pointer',
                fontSize: 12,
                whiteSpace: 'nowrap',
                opacity: busy ? 0.6 : 1,
              },
            },
            h(BoardIcon, { size: 14 }),
            on ? t('toggle.on') : t('toggle.off'),
          )
        }

        // ------------------------------------------------- continuation consent
        // 「是否续推？」：每一轮续推都要用户点头。没有待确认时这个组件什么都不
        // 渲染（不占输入框的地方）；用户点完立刻通知投递器，不用等下一轮轮询。
        function ContinueIcon(props) {
          var size = props && props.size ? props.size : 14
          return h(
            'svg',
            {
              viewBox: '0 0 24 24',
              width: size,
              height: size,
              'aria-hidden': true,
              fill: 'none',
              stroke: 'currentColor',
              'stroke-width': 1.7,
              'stroke-linecap': 'round',
              style: { display: 'block', flex: 'none' },
            },
            h('path', { d: 'M20 12a8 8 0 1 1-2.34-5.66' }),
            h('path', { d: 'M20 4v4h-4' }),
          )
        }

        function ContinueConsentButton(props) {
          var sessionId = props && props.sessionId
          var dataState = React.useState(null)
          var data = dataState[0]
          var setData = dataState[1]
          var rootState = React.useState(null)
          var root = rootState[0]
          var setRoot = rootState[1]
          var busyState = React.useState(false)
          var busy = busyState[0]
          var setBusy = busyState[1]
          var errorState = React.useState('')
          var error = errorState[0]
          var setError = errorState[1]

          var load = React.useCallback(
            function () {
              if (!sessionId) return
              apiGet('state', { session: sessionId })
                .then(function (payload) {
                  if (!payload) return
                  setData(payload)
                  // 「不续推」要靠 root 找到活动任务，宿主才会排收尾指令。
                  setRoot((payload.status && payload.status.root) || (payload.scope && payload.scope.root) || null)
                })
                .catch(function () {})
            },
            [sessionId],
          )
          React.useEffect(function () {
            load()
            // 轮询只是兜底：用户点完会走共享通知，立刻刷新。
            var timer = setInterval(load, 2000)
            return function () {
              clearInterval(timer)
            }
          }, [load])

          function decide(decision) {
            if (!sessionId || busy) return
            setBusy(true)
            setError('')
            var body = { session: sessionId, decision: decision }
            // 「不续推」时宿主要靠 root 找活动任务来排收尾指令；拿不到也照样发。
            if (root) body.root = root
            apiPost('continue.consent', body)
              .then(function (payload) {
                if (payload && payload.ok === false) {
                  setError(String(payload.error || payload.reason || t('continue.failed')))
                  return
                }
                // 宿主已记录这次决定：刷新状态，并叫醒投递器。
                notifyContinueChanged()
                load()
              })
              .catch(function (err) {
                setError(String((err && err.message) || t('continue.failed')))
              })
              .then(function () {
                setBusy(false)
              })
          }

          var pending = data && data.continue ? data.continue : null
          var needConsent = Boolean(pending && pending.needConsent === true)
          // 没待确认就彻底不占地方。
          if (!needConsent) return null
          return h(
            'div',
            {
              'aria-label': t('continue.pending'),
              title: t('continue.pending') + ' · ' + t('continue.hint'),
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 26,
                fontSize: 12,
                color: C.sub,
              },
            },
            h(ContinueIcon, { size: 14 }),
            h('span', { style: { color: C.text, whiteSpace: 'nowrap' } }, t('continue.ask')),
            button(t('continue.accept'), function () {
              decide('accept')
            }, { primary: true, disabled: busy }),
            button(t('continue.decline'), function () {
              decide('decline')
            }, { disabled: busy }),
            error ? h('span', { style: { color: '#c0392b', fontSize: 11, whiteSpace: 'nowrap' } }, error) : null,
          )
        }

        // ------------------------------------------------------------- board
        // ------------------------------------------------------- answer cards
        // A `pdsh` fence in a reply renders as a card (no children => the code
        // block is fully replaced).
        function PdshFence(props) {
          var model = pdshFenceModel(props && props.code)
          var pct = model.progress == null ? null : model.progress
          return h(
            'div',
            {
              style: {
                border: '1px solid ' + C.line,
                borderRadius: 10,
                background: C.layer,
                padding: '10px 12px',
                margin: '6px 0',
                fontSize: 12,
                color: C.text,
                lineHeight: 1.6,
              },
            },
            model.title ? h('div', { style: { fontWeight: 600, marginBottom: 6 } }, model.title) : null,
            pct === null
              ? null
              : h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
                  h(
                    'span',
                    { style: { flex: 1, height: 6, borderRadius: 999, background: C.line, overflow: 'hidden', display: 'block' } },
                    h('span', {
                      style: {
                        display: 'block',
                        height: '100%',
                        width: pct + '%',
                        background: pct > 80 ? '#c0392b' : pct > 65 ? '#d68910' : C.accent,
                      },
                    }),
                  ),
                  h('span', { style: { fontSize: 11, color: C.sub } }, pct + '%'),
                ),
            model.rows.length
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 3, marginBottom: model.bullets.length || model.note ? 6 : 0 } },
                  model.rows.map(function (row, index) {
                    return h(
                      'div',
                      { key: 'row' + index, style: { display: 'flex', gap: 8 } },
                      h('span', { style: { color: C.sub, minWidth: 72 } }, row.key),
                      h('span', null, row.value),
                    )
                  }),
                )
              : null,
            model.bullets.length
              ? h(
                  'ul',
                  { style: { margin: '0 0 0 18px', padding: 0 } },
                  model.bullets.map(function (item, index) {
                    return h('li', { key: 'b' + index, style: { margin: '2px 0' } }, item)
                  }),
                )
              : null,
            model.note
              ? h('div', { style: { marginTop: 6, fontSize: 11, color: C.sub, borderTop: '1px dashed ' + C.line, paddingTop: 6 } }, model.note)
              : null,
          )
        }

        // ----------------------------------------------------------- graph view
        var GRAPH_W = 320
        var GRAPH_H = 300
        var GRAPH_COLORS = ['#3b7ddd', '#3fa45b', '#c0392b', '#d68910', '#8e44ad', '#16a085']

        function GraphView(props) {
          var nodes = (props && props.nodes) || []
          var onSelect = props && props.onSelect
          var model = React.useMemo(function () {
            var links = pdshGraphLinks(nodes)
            return { links: links, points: pdshGraphLayout(nodes, links, { width: GRAPH_W, height: GRAPH_H, iterations: 220 }) }
          }, [nodes])

          var positions = {}
          model.points.forEach(function (point) {
            positions[point.id] = point
          })
          var degree = {}
          model.links.forEach(function (link) {
            degree[link.a] = (degree[link.a] || 0) + 1
            degree[link.b] = (degree[link.b] || 0) + 1
          })
          // one colour per task: the cluster you see is the task you ran
          var colorOf = {}
          var palette = 0
          nodes.forEach(function (node) {
            var key = node && node.task ? String(node.task) : ''
            if (key && colorOf[key] === undefined) {
              colorOf[key] = GRAPH_COLORS[palette % GRAPH_COLORS.length]
              palette += 1
            }
          })

          return h(
            'div',
            { style: { padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 } },
            h(
              'svg',
              {
                viewBox: '0 0 ' + GRAPH_W + ' ' + GRAPH_H,
                width: '100%',
                height: GRAPH_H,
                style: { display: 'block', touchAction: 'manipulation' },
              },
              model.links.map(function (link, index) {
                var from = positions[link.a]
                var to = positions[link.b]
                if (!from || !to) return null
                return h('line', {
                  key: 'edge-' + index,
                  x1: from.x,
                  y1: from.y,
                  x2: to.x,
                  y2: to.y,
                  stroke: link.sameTask ? C.accent : C.line,
                  strokeOpacity: link.sameTask ? 0.55 : 0.4,
                  strokeWidth: 1 + Math.min(2, link.shared.length * 0.7),
                  strokeDasharray: link.sameTask ? undefined : '3 3',
                })
              }),
              nodes.map(function (node) {
                var point = positions[node.id]
                if (!point) return null
                var radius = 5 + Math.min(5, degree[node.id] || 0)
                var color = colorOf[node.task ? String(node.task) : ''] || C.accent
                return h(
                  'g',
                  {
                    key: node.id,
                    onClick: function () {
                      if (typeof onSelect === 'function') onSelect(node)
                    },
                    style: { cursor: 'pointer' },
                  },
                  h('title', null, node.title + (node.task ? ' · ' + node.task : '')),
                  h('circle', {
                    cx: point.x,
                    cy: point.y,
                    r: radius,
                    fill: color,
                    fillOpacity: 0.88,
                    stroke: C.bg,
                    strokeWidth: 1.5,
                  }),
                  h(
                    'text',
                    { x: point.x, y: point.y + radius + 9, textAnchor: 'middle', fontSize: 8, fill: C.sub },
                    pdshGraphLabel(node.title, 10),
                  ),
                )
              }),
            ),
            h('div', { style: { fontSize: 10, color: C.sub } }, t('board.graphHint')),
          )
        }

        function MemoryBoard(props) {
          var sessionId = props && props.sessionId
          var dataState = React.useState(null)
          var data = dataState[0]
          var setData = dataState[1]
          var queryState = React.useState('')
          var query = queryState[0]
          var setQuery = queryState[1]
          var nodesState = React.useState([])
          var nodes = nodesState[0]
          var setNodes = nodesState[1]
          var healthState = React.useState(null)
          var health = healthState[0]
          var setHealth = healthState[1]
          var detailState = React.useState(null)
          var detail = detailState[0]
          var setDetail = detailState[1]
          var noticeState = React.useState('')
          var notice = noticeState[0]
          var setNotice = noticeState[1]
          var viewState = React.useState('list')
          var view = viewState[0]
          var setView = viewState[1]
          var selectedState = React.useState('')
          var selected = selectedState[0]
          var setSelected = selectedState[1]
          var groupState = React.useState(false)
          var grouped = groupState[0]
          var setGrouped = groupState[1]
          var collapsedState = React.useState({})
          var collapsed = collapsedState[0]
          var setCollapsed = collapsedState[1]

          var root = data && data.status && data.status.root ? data.status.root : undefined
          var projects = (data && data.projects) || []

          var load = React.useCallback(function (nextQuery, rootOverride) {
            var target = rootOverride || selected || undefined
            apiGet('state', { session: sessionId, root: target }).then(function (payload) {
              setData(payload)
              var activeRoot = payload && payload.status && payload.status.root
              if (!activeRoot) return
              apiGet('memory.list', { root: activeRoot, q: nextQuery || '', limit: 50 }).then(function (list) {
                setNodes((list && list.nodes) || [])
              })
            })
          }, [sessionId, selected])

          React.useEffect(function () {
            load('')
          }, [load])

          function reindex() {
            if (!root) return
            setNotice(t('settings.running'))
            apiPost('memory.reindex', { root: root, force: false }).then(function (report) {
              setHealth(report)
              setNotice('')
              load(query, root)
            })
          }

          function exportMemory() {
            if (!root) return
            setNotice(t('settings.running'))
            apiPost('memory.export', { root: root }).then(function (result) {
              setNotice(
                result && result.ok
                  ? t('board.exported', { path: result.path, n: result.nodes })
                  : t('board.exportFailed'),
              )
            })
          }

          function open(id) {
            apiGet('memory.get', { root: root, id: id }).then(function (payload) {
              if (payload && payload.ok) setDetail(payload.node)
            })
          }

          function saveDetail(next) {
            apiPost('memory.save', {
              root: root,
              id: next.id,
              title: next.title,
              summary: next.summary,
              tags: (next.tags || []).join(', '),
              body: next.bodyText,
            }).then(function () {
              setNotice(t('board.saved'))
              setDetail(null)
              load(query, root)
            })
          }

          if (!root) return miss(t('board.title'), t('board.noProject'))

          if (detail) {
            return h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', height: '100%', background: C.bg, color: C.text } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid ' + C.line } },
                button('← ' + t('board.back'), function () {
                  setDetail(null)
                }),
                h('span', { style: { flex: 1, fontSize: 12, color: C.sub } }, t('board.detail')),
                button(t('board.save'), function () {
                  saveDetail(detail)
                }, { primary: true }),
              ),
              h(
                'div',
                { style: { padding: 12, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 8 } },
                h('div', { style: { fontSize: 11, color: C.sub } }, detail.id + ' · ' + (detail.created || '')),
                input(detail.title || '', function (value) {
                  setDetail(Object.assign({}, detail, { title: value }))
                }, { width: '100%' }),
                input(detail.summary || '', function (value) {
                  setDetail(Object.assign({}, detail, { summary: value }))
                }, { width: '100%', placeholder: 'summary' }),
                h('textarea', {
                  value: detail.bodyText || '',
                  onChange: function (event) {
                    setDetail(Object.assign({}, detail, { bodyText: event.target.value }))
                  },
                  style: {
                    minHeight: 240,
                    padding: 10,
                    borderRadius: 8,
                    border: '1px solid ' + C.line,
                    background: C.layer,
                    color: C.text,
                    fontSize: 12,
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    lineHeight: 1.6,
                    resize: 'vertical',
                  },
                }),
              ),
            )
          }

          function renderNode(node) {
            return h(
              'div',
              {
                key: node.id,
                onClick: function () {
                  open(node.id)
                },
                style: { padding: '9px 12px', borderBottom: '1px solid ' + C.line, cursor: 'pointer' },
              },
              h('div', { style: { fontSize: 12, color: C.text, marginBottom: 3 } }, node.title),
              h('div', { style: { fontSize: 11, color: C.sub, lineHeight: 1.55 } }, node.summary || '—'),
              h(
                'div',
                { style: { display: 'flex', gap: 5, marginTop: 5, flexWrap: 'wrap' } },
                (node.tags || []).map(function (value) {
                  return chip(String(value))
                }),
                h('span', { style: { fontSize: 10, color: C.sub } }, node.id),
              ),
            )
          }

          function renderList() {
            if (!grouped) return nodes.map(renderNode)
            return pdshGroupByTask(nodes).map(function (group) {
              var key = group.task || ' unassigned'
              var shut = collapsed[key] === true
              return h(
                'div',
                { key: 'group' + key },
                h(
                  'div',
                  {
                    onClick: function () {
                      var next = Object.assign({}, collapsed)
                      next[key] = !shut
                      setCollapsed(next)
                    },
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '6px 12px',
                      background: C.layer,
                      borderBottom: '1px solid ' + C.line,
                      cursor: 'pointer',
                      fontSize: 11,
                      color: C.sub,
                      position: 'sticky',
                      top: 0,
                    },
                  },
                  h('span', null, (shut ? '▸ ' : '▾ ') + (group.task || t('board.unassigned'))),
                  h('span', null, t('board.groupCount', { n: group.nodes.length })),
                ),
                shut ? null : group.nodes.map(renderNode),
              )
            })
          }

          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', height: '100%', background: C.bg, color: C.text } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid ' + C.line, flexWrap: 'wrap' } },
              h('strong', { style: { fontSize: 12 } }, t('board.title')),
              projects.length > 1
                ? h(
                    'select',
                    {
                      value: root,
                      title: t('board.project'),
                      onChange: function (event) {
                        var next = event.target.value
                        setSelected(next)
                        load(query, next)
                      },
                      style: {
                        height: 24,
                        borderRadius: 6,
                        border: '1px solid ' + C.line,
                        background: C.layer,
                        color: C.text,
                        fontSize: 11,
                        padding: '0 6px',
                        maxWidth: 190,
                      },
                    },
                    projects.map(function (project) {
                      return h('option', { key: project.root, value: project.root }, project.title || basename(project.root))
                    }),
                  )
                : chip(basename(root)),
              h('span', { style: { flex: 1 } }),
              input(query, function (value) {
                setQuery(value)
                load(value)
              }, { placeholder: t('board.search'), width: 150 }),
              button(t('board.list'), function () {
                setView('list')
              }, { primary: view === 'list', title: t('board.list') }),
              button(t('board.graph'), function () {
                setView('graph')
              }, { primary: view === 'graph', title: t('board.graph') }),
              view === 'list'
                ? button(grouped ? t('board.ungroup') : t('board.group'), function () {
                    setGrouped(!grouped)
                  }, { primary: grouped, title: t('board.group') })
                : null,
              button(t('board.reindex'), reindex),
              button(t('board.export'), exportMemory),
              button(t('board.refresh'), function () {
                load(query, root)
              }),
            ),
            h(
              'div',
              { style: { fontSize: 11, color: C.sub, padding: '5px 12px', borderBottom: '1px solid ' + C.line, display: 'flex', gap: 12, flexWrap: 'wrap' } },
              h('span', null, t('board.nodes') + ': ' + nodes.length),
              health ? h('span', null, t('board.health') + ': ' + (health.stale ? t('board.healthBad') : t('board.healthOk'))) : null,
              data && data.auto && (data.auto.queued || data.auto.fired || data.auto.skipped)
                ? h(
                    'span',
                    { title: data.auto.lastReason ? t('board.auto') + ': ' + data.auto.lastReason : undefined },
                    t('board.autoStats', {
                      queued: data.auto.queued || 0,
                      fired: data.auto.fired || 0,
                      skipped: data.auto.skipped || 0,
                    }) + (data.auto.lastReason ? ' · ' + data.auto.lastReason : ''),
                  )
                : null,
              data && data.compact && data.compact.available === false
                ? h('span', { title: data.compact.unavailableReason || '', style: { color: '#c0392b' } }, t('board.compactOff'))
                : null,
              data && data.compact && data.compact.available !== false && data.compact.self === true && data.compact.platform === false
                ? h('span', { title: data.compact.unavailableReason || '', style: { color: C.sub } }, t('board.compactSelf'))
                : null,
              notice ? h('span', { style: { color: C.accent } }, notice) : null,
            ),
            h(
              'div',
              { style: { flex: 1, minHeight: 0, overflow: 'auto' } },
              nodes.length === 0
                ? miss(t('board.empty'), '')
                : view === 'graph'
                ? h(GraphView, {
                    nodes: nodes,
                    onSelect: function (node) {
                      open(node.id)
                    },
                  })
                : renderList(),
            ),
          )
        }

        function BoardTitle(props) {
          return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } }, h(BoardIcon, { size: 14 }), t('tab.title'))
        }

        // ------------------------------------------------------------- dock
        function DockStatus(props) {
          var sessionId = props && props.sessionId
          var state = React.useState(null)
          var data = state[0]
          var setData = state[1]
          var load = React.useCallback(function () {
            apiGet('state', { session: sessionId }).then(setData).catch(function () {
              setData(null)
            })
          }, [sessionId])
          React.useEffect(function () {
            load()
            var timer = setInterval(load, 15000)
            return function () {
              clearInterval(timer)
            }
          }, [load])

          // 轮次用完时的两个选择：再来一轮（轮次重置）或现在收尾。两条都走同一个队列，
          // 由页面投递，和自动续推同一条路。
          function grant(mode) {
            var target = (data && data.status && data.status.root) || root
            if (!sessionId || !target) return
            apiPost('continue.grant', { session: sessionId, root: target, mode: mode })
              .then(function () {
                load()
              })
              .catch(function () {})
          }

          var status = (data && data.status) || {}
          var root = status.root
          var enabled = data && data.session ? data.session.enabled !== false : true
          if (!root) {
            return h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 11, color: C.sub, padding: '2px 2px 0' } },
              h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: C.line } }),
              t('dock.noProject'),
            )
          }
          var active = status.state && status.state.activeTask
          var git = status.git || {}
          var dirty = (git.dirty || []).length
          var pressure = data && data.pressure
          var injectView = pdshInjectView(data && data.inject)
          var cont = pdshContinueState({ auto: data && data.auto, continue: data && data.continue, activeTask: active })
          var labelSpec = pdshContinueLabel(cont)
          var contLabel = t(labelSpec.key, labelSpec.params)
          var pct = pressure && pressure.ratio ? Math.min(100, Math.round(pressure.ratio * 100)) : 0
          var decision = data && data.decision
          var lastCompacted = data && data.compact && data.compact.last ? data.compact.last.compaction : null
          var verdict = data && data.compact && data.compact.mine ? data.compact.mine.verdict : null
          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 9, fontSize: 11, color: C.sub, padding: '2px 2px 0', flexWrap: 'wrap' } },
            h('span', {
              style: { width: 6, height: 6, borderRadius: '50%', background: !enabled ? C.line : active ? C.accent : '#3fa45b', flex: 'none' },
            }),
            h('span', { style: { color: C.text } }, basename(root)),
            h('span', null, '· ' + (enabled ? (active ? t('dock.active') + ': ' + (active.goal || active.id) : t('dock.idle')) : t('dock.off'))),
            h('span', null, '· ' + (git.branch || 'detached') + (dirty ? ' · ' + t('dock.changed', { n: dirty }) : '')),
            pressure
              ? h(
                  'span',
                  { title: pressure.tokens + ' / ' + pressure.window + ' tokens', style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
                  h('span', {
                    style: { width: 46, height: 4, borderRadius: 999, background: C.line, overflow: 'hidden', display: 'inline-block' },
                  }, h('span', { style: { display: 'block', height: '100%', width: pct + '%', background: pct > 80 ? '#c0392b' : pct > 65 ? '#d68910' : C.accent } })),
                  h('span', null, pct + '%'),
                )
              : null,
            enabled ? h('span', { title: t('board.auto') + ': ' + (cont.reason || '—') }, '· ' + contLabel) : null,
            // "did it actually compact?" — the backend label is not an answer, the
            // last report is.
            lastCompacted && lastCompacted.ok === true && lastCompacted.shadowedSeqs
              ? h('span', { title: 'shadowed ' + (lastCompacted.shadowedTokenCount || 0) + ' tokens' }, '· ' + t('dock.compacted', { n: lastCompacted.shadowedSeqs.length }))
              : null,
            lastCompacted && lastCompacted.ok === false
              ? h('span', { title: String(lastCompacted.error || lastCompacted.reason || '') }, '· ' + t('dock.compactFailed'))
              : null,
            // 注入压缩与前缀缓存：省了多少、前缀漂没漂，就地看，不靠猜。
            injectView && injectView.saved
              ? h(
                  'span',
                  { title: (data.inject.compress.inputChars + ' → ' + data.inject.compress.outputChars) + ' chars · ' + injectView.tokens + ' tokens' },
                  '· ' + t('dock.injectSaved', { n: injectView.saved, p: injectView.percent }),
                )
              : null,
            injectView && injectView.drift !== null
              ? h(
                  'span',
                  {
                    title: t(injectView.drift ? 'dock.injectDriftTitle' : 'dock.injectStableTitle'),
                    style: injectView.drift ? { color: '#d68910' } : null,
                  },
                  '· ' + t(injectView.drift ? 'dock.injectDrift' : 'dock.injectStable'),
                )
              : null,
            // Compaction is not a background timer: it runs at a turn boundary. Say
            // so instead of leaving a full window looking ignored.
            verdict === 'pending-at-next-turn'
              ? h('span', { style: { color: C.accent } }, '· ' + t('dock.pendingCompact'))
              : null,
            // No live agent means no measured pressure: say so instead of drawing 0%.
            verdict === 'unknown' ? h('span', { title: (data && data.scope && data.scope.source) || '' }, '· ' + t('dock.notLoaded')) : null,
            h('span', { style: { flex: 1 } }),
            button(t('dock.open'), function () {
              openBoard(sessionId)
            }),
            ),
            decision
              ? h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, padding: '0 2px 2px', flexWrap: 'wrap' } },
                  h('span', { style: { color: C.accent } }, t('dock.decision', { rounds: decision.rounds || 0, max: decision.maxRounds || 0 })),
                  button(t('dock.decisionMore'), function () {
                    grant('more')
                  }, { primary: true }),
                  button(t('dock.decisionClose'), function () {
                    grant('close')
                  }),
                )
              : null,
          )
        }

        // ------------------------------------------- answer visualization (tool cards)
        function collectStrings(value, out, depth) {
          if (out.length > 40 || depth > 4 || value === null || value === undefined) return out
          if (typeof value === 'string') {
            if (value.length) out.push(value)
            return out
          }
          if (Array.isArray(value)) {
            for (var i = 0; i < value.length; i += 1) collectStrings(value[i], out, depth + 1)
            return out
          }
          if (typeof value === 'object') {
            var keys = Object.keys(value)
            for (var k = 0; k < keys.length; k += 1) collectStrings(value[keys[k]], out, depth + 1)
          }
          return out
        }
        // The tool-result block shape is owner-owned and may change; find our own
        // JSON output instead of depending on one field name.
        function payloadOf(props) {
          var block = props && props.block
          if (!block) return null
          var strings = collectStrings(block, [], 0)
          for (var i = 0; i < strings.length; i += 1) {
            var text = String(strings[i]).trim()
            if (text.charAt(0) !== '{') continue
            try {
              return JSON.parse(text)
            } catch (error) {
              /* keep looking */
            }
          }
          return null
        }
        function kv(label, value) {
          return h(
            'div',
            { style: { display: 'flex', gap: 8, fontSize: 11, lineHeight: 1.7 } },
            h('span', { style: { color: C.sub, minWidth: 62, flex: 'none' } }, label),
            h('span', { style: { wordBreak: 'break-all' } }, String(value === undefined || value === null ? '—' : value)),
          )
        }
        function card(title, tone, rows) {
          return h(
            'div',
            {
              style: {
                border: '1px solid ' + C.line,
                borderRadius: 9,
                padding: '9px 11px',
                margin: '4px 0',
                background: C.layer,
                color: C.text,
                fontSize: 12,
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: rows.length ? 7 : 0 } },
              h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: tone, flex: 'none' } }),
              h('strong', { style: { fontSize: 12 } }, title),
            ),
            rows.length ? h('div', null, rows.map(function (item, index) { return h('div', { key: index }, item) })) : null,
          )
        }
        function PowerdshToolView(props) {
          var name = (props && props.toolName) || 'pdsh'
          var phase = props && props.phase
          var label = t('card.' + name)
          if (label === 'card.' + name) label = name
          var data = payloadOf(props)
          if (!data || data.ok === false) {
            return card(
              'PowerDSH · ' + label,
              phase === 'result' ? C.line : C.accent,
              [kv('状态', data ? data.reason || data.error || '失败' : phase === 'preparing' ? '准备中…' : phase === 'start' ? '运行中…' : '完成')],
            )
          }
          var rows = []
          if (name === 'pdsh_task_start') {
            rows.push(kv('任务', data.task && data.task.id), kv('目标', data.task && data.task.goal), kv('分支', data.task && data.task.branch), kv('worktree', (data.task && data.task.worktree) || '无'))
          } else if (name === 'pdsh_task_done') {
            rows.push(kv('任务', data.task), kv('节点', (data.nodes || []).join(', ') || '无'), kv('tag', data.tag || '—'))
            rows.push(kv('合并', data.merge && data.merge.commit ? String(data.merge.commit).slice(0, 8) : data.merge && data.merge.ok === false ? '冲突未合并' : '无变更'))
            if (data.warnings && data.warnings.length) rows.push(kv('告警', data.warnings.join('; ')))
          } else if (name === 'pdsh_fanout') {
            rows.push(kv('分片', (data.slices || []).map(function (slice) { return slice.label }).join(' · ')), kv('提示词≈', (data.estimatedPromptTokens || 0) + ' tok'))
          } else if (name === 'pdsh_memory_get') {
            rows.push(kv('节点', (data.id || '—') + (data.title ? ' · ' + data.title : '')))
            rows.push(kv('正文', String(data.body || '').length + ' 字符'))
            if (data.task) rows.push(kv('任务', data.task))
          } else if (name === 'pdsh_memory_search') {
            rows.push(kv('命中', (data.hits || []).length + ' 条'))
            ;(data.hits || []).slice(0, 3).forEach(function (hit) {
              rows.push(kv('·', hit.title + '  (' + hit.id + ')'))
            })
          } else if (name === 'pdsh_project') {
            rows.push(kv('项目', data.root), kv('分支', data.branch), kv('脏文件', data.dirty))
            rows.push(kv('任务', data.activeTask ? data.activeTask.id + ' · ' + data.activeTask.goal : '无'))
            if (data.pressure) rows.push(kv('上下文', Math.round(data.pressure.ratio * 100) + '%  ' + data.pressure.tokens + '/' + data.pressure.window))
          } else {
            rows.push(kv('结果', '完成'))
          }
          return card('PowerDSH · ' + label, phase === 'result' ? '#3fa45b' : C.accent, rows)
        }

        // ---------------------------------- auto-continue delivery (host → here)
        // Host-side appends into a live session are refused, so the directive is
        // queued and delivered through the composer's own input actions — the
        // same path the user's Enter key takes.
        function ContinuationRunner(props) {
          var sessionId = props && props.sessionId
          var actions = props && props.inputActions
          var useInput = props && props.useInput
          // Fail-safe gate: deliver only while the composer is empty AND idle.
          // Anything unreadable counts as busy — a continuation directive must
          // never overwrite text the user is typing.
          var busy = true
          if (typeof useInput === 'function') {
            try {
              busy = useInput(pdshComposerBusy)
            } catch (error) {
              busy = true
            }
          }
          var busyRef = React.useRef(busy)
          var warnedRef = React.useRef(false)
          React.useEffect(function () {
            busyRef.current = busy
          }, [busy])
          React.useEffect(function () {
            if (!sessionId) return undefined
            var disposed = false
            var inflight = false
            var again = false
            function release() {
              inflight = false
              if (again) {
                again = false
                setTimeout(check, 0)
              }
            }
            function check() {
              if (disposed) return
              if (inflight) {
                again = true
                return
              }
              if (busyRef.current) return // user is editing: wait, do not steal the draft
              inflight = true
              apiGet('state', { session: sessionId })
                .then(function (payload) {
                  if (disposed) return release()
                  var next = payload && payload.continue
                  if (!next || !next.text) return release()
                  // 用户拍板优先：这轮续推在等确认时，一个字都不能写进输入框。
                  if (next.needConsent === true) return release()
                  if (busyRef.current) return release() // typed while the fetch was in flight
                  var canDraft = actions && typeof actions.setDraft === 'function'
                  var canSubmit = actions && typeof actions.submit === 'function'
                  if (!canDraft || !canSubmit) {
                    // Keep the directive queued: it expires on its own, and a
                    // later tick may still find the input actions mounted.
                    if (!warnedRef.current) {
                      warnedRef.current = true
                      try {
                        console.warn('[powerdsh] 续推等待输入框接口（setDraft/submit）')
                      } catch (error) {
                        /* console unavailable */
                      }
                    }
                    return release()
                  }
                  try {
                    actions.setDraft(next.text)
                  } catch (error) {
                    return release()
                  }
                  setTimeout(function () {
                    if (disposed) return release()
                    try {
                      actions.submit()
                    } catch (error) {
                      return release()
                    }
                    apiPost('continue.ack', { session: sessionId })
                      .catch(function () {})
                      .then(release)
                  }, 150)
                })
                .catch(release)
            }
            var timer = setInterval(check, 3000)
            // 同意框和投递器在同一个模块里：用户答完立刻再查一次，不用等 3 秒。
            var unwatch = watchContinueChanged(check)
            check()
            return function () {
              disposed = true
              clearInterval(timer)
              unwatch()
            }
          }, [sessionId, actions])
          return null
        }

        // -------------------------------------------------------- settings page
        function SettingsPage() {
          var state = React.useState(null)
          var data = state[0]
          var setData = state[1]
          var noticeState = React.useState('')
          var notice = noticeState[0]
          var setNotice = noticeState[1]
          var doctorState = React.useState(null)
          var doctor = doctorState[0]
          var setDoctor = doctorState[1]
          var doctorBusyState = React.useState(false)
          var doctorBusy = doctorBusyState[0]
          var setDoctorBusy = doctorBusyState[1]

          var load = React.useCallback(function () {
            apiGet('state').then(setData)
          }, [])
          React.useEffect(function () {
            load()
          }, [load])

          var status = (data && data.status) || {}
          var config = status.config || {}
          var projects = (data && data.projects) || []
          var root = status.root
          var stats = data && data.stats
  var cost = data && data.cost

          function runDoctorSelfCheck() {
            if (!root || doctorBusy) return
            setDoctorBusy(true)
            apiGet('doctor', { root: root })
              .then(function (result) {
                setDoctorBusy(false)
                var report = result && result.doctor
                if (report) { setDoctor(report); setNotice('') }
                else setNotice(t('settings.saveFailed') + ': ' + ((result && (result.reason || result.error)) || '?'))
              })
              .catch(function (error) {
                setDoctorBusy(false)
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }
          function saveConfig(patch) {
            if (!root) {
              setNotice(t('settings.noRoot'))
              return
            }
            apiPost('config.save', Object.assign({ root: root }, patch))
              .then(function (result) {
                if (result && result.ok === true) {
                  setNotice('')
                  load()
                  return
                }
                // A dead project root used to look like "the switch does nothing".
                setNotice(t('settings.saveFailed') + ': ' + ((result && (result.error || result.reason)) || '?'))
              })
              .catch(function (error) {
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }


          return h(
            'div',
            { style: { padding: '4px 2px', color: C.text, maxWidth: 720 } },
            h('h3', { style: { fontSize: 14, margin: '6px 0 10px' } }, t('settings.title')),
            row(
              t('settings.root'),
              h('span', { style: { fontSize: 12, color: C.sub } }, root || t('settings.noProjectYet')),
              t('settings.rootHint'),
            ),
            root
              ? row(
                  t('settings.doctor'),
                  button(doctorBusy ? t('settings.doctorBusy') : t('settings.doctorRun'), runDoctorSelfCheck, { disabled: doctorBusy || !root }),
                  t('settings.doctorHint'),
                )
              : null,
            doctor
              ? h(
                  'div',
                  { style: { margin: '2px 0 12px', fontSize: 11, lineHeight: 1.7 } },
                  h('div', { style: { color: doctor.ok ? C.sub : '#c0392b' } }, doctor.summary + ' · ' + doctor.generatedAt),
                  doctor.checks.map(function (item) {
                    return h(
                      'div',
                      { key: item.id, style: { color: item.ok ? C.sub : '#c0392b' } },
                      (item.ok ? '✓ ' : '✗ ') + item.id + ' — ' + item.detail,
                    )
                  }),
                )
              : null,
            cost
              ? h(
                  'div',
                  { style: { margin: '2px 0 12px', fontSize: 11, lineHeight: 1.8, color: C.sub } },
                  h('div', { style: { fontWeight: 600, color: C.text } }, t('settings.costTitle')),
                  h(
                    'div',
                    null,
                    t('settings.costNow') + ': ' + t('settings.costAlways'),
                  ),
                  h(
                    'div',
                    null,
                    t('settings.costSaved') + ': ' + Math.round(cost.today.savedTokens) + ' tokens · ¥' + Number(cost.today.savedYuan || 0).toFixed(4) +
                      ' · ' + t('settings.costCode') + ': ' + Math.round(cost.today.codeSavedTokens || 0) + ' tokens',
                  ),
                  h(
                    'div',
                    null,
                    t('settings.costTokens') + ': ' + t('settings.costIn') + ' ' + Math.round(cost.today.inTokens || 0) +
                      ' · ' + t('settings.costOut') + ' ' + Math.round(cost.today.outTokens || 0) +
                      ' · ' + t('settings.costCached') + ' ' + Math.round(cost.today.cachedTokens || 0) +
                      ' · ' + t('settings.costThinking') + ' ' + Math.round(cost.today.reasoningTokens || 0) +
                      ' · ' + t('settings.costTools') + ' ' + Math.round(cost.today.toolCalls || 0),
                  ),
                  h(
                    'div',
                    null,
                    t('settings.costRecent') + ': ' + (cost.recent && cost.recent.count
                      ? t('settings.costRecentLine')
                          .replace('{in}', String(cost.recent.avgIn))
                          .replace('{out}', String(cost.recent.avgOut))
                          .replace('{hit}', cost.recent.cacheHitRate === null ? '-' : Math.round(cost.recent.cacheHitRate * 100) + '%')
                          .replace('{top}', String(cost.recent.topByOut?.out ?? '-'))
                      : t('settings.costRecentNone')),
                  ),
                  data && data.reflect && data.reflect.score
                    ? h(
                        'div',
                        null,
                        t('settings.continueScore') + ': ' + t('settings.continueScoreLine')
                          .replace('{p}', String(data.reflect.score.p))
                          .replace('{reasons}', (data.reflect.score.reasons || []).map(function (r) { return r.label }).join(' + ') || '无证据'),
                      )
                    : h('div', null, t('settings.continueScore') + ': ' + t('settings.continueScoreNone')),
                  data && data.reflect && data.reflect.calibration && data.reflect.calibration.samples
                    ? h(
                        'div',
                        null,
                        t('settings.continueScoreCalib')
                          .replace('{above}', data.reflect.calibration.aboveRate === null ? t('settings.continueScoreNoData') : Math.round(data.reflect.calibration.aboveRate * 100) + '%')
                          .replace('{below}', data.reflect.calibration.belowRate === null ? t('settings.continueScoreNoData') : Math.round(data.reflect.calibration.belowRate * 100) + '%')
                          .replace('{n}', String(data.reflect.calibration.samples)),
                      )
                    : null,
                  data && data.dedupe
                    ? h(
                        'div',
                        null,
                        t('settings.dedupe') + ': ' + t('settings.dedupeLine')
                          .replace('{hits}', String(data.dedupe.hits || 0))
                          .replace('{chars}', String(data.dedupe.savedChars || 0)),
                      )
                    : null,
                )
              : null,
            stats && stats.derived
              ? h(
                  'div',
                  { style: { margin: '2px 0 12px', fontSize: 11, lineHeight: 1.8, color: C.sub } },
                  h('div', { style: { fontWeight: 600, color: C.text } }, t('settings.savings')),
                  h(
                    'div',
                    null,
                    t('settings.savingsSaved') + ': ' + stats.derived.modelCallsSaved +
                      ' · ' + t('settings.savingsMechanical') + ': ' +
                      (stats.derived.mechanicalShare === null ? t('settings.savingsNoData') : Math.round(stats.derived.mechanicalShare * 100) + '%') +
                      ' · ' + t('settings.savingsDelivery') + ': ' +
                      (stats.derived.deliveryRate === null ? t('settings.savingsNoData') : Math.round(stats.derived.deliveryRate * 100) + '% (' + stats.derived.delivered + '/' + stats.derived.queued + ')'),
                  ),
                  h('div', null, t('settings.savingsHint')),
                )
              : null,
            root
              ? row(t('settings.autoAuthorize'), toggle(config.autoAuthorize !== false, function (value) {
                  saveConfig({ autoAuthorize: value })
                }), t('settings.autoAuthorizeHint'))
              : null,
            projects.length
              ? row(
                  t('settings.projects'),
                  h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-end' } },
                    projects.map(function (project) {
                      return h('div', { key: project.root, style: { fontSize: 11, color: C.sub } }, project.title + ' — ' + project.root)
                    }),
                  ),
                )
              : null,
            root
              ? h(
                  'div',
                  null,
                  row(t('settings.autoCommit'), toggle(Boolean(config.autoCommit), function (value) {
                    saveConfig({ autoCommit: value })
                  })),
                  row(t('settings.inject'), toggle(Boolean(config.injectEnabled), function (value) {
                    saveConfig({ injectEnabled: value })
                  })),
                  row(t('settings.subagents'), toggle(Boolean(config.injectInSubagents), function (value) {
                    saveConfig({ injectInSubagents: value })
                  }), t('settings.subagentsHint')),
                  row(t('settings.journal'), toggle(config.journalTurns !== false, function (value) {
                    saveConfig({ journalTurns: value })
                  }), t('settings.journalHint')),
                  row(t('settings.reflect'), toggle(config.reflectEnabled !== false, function (value) {
                    saveConfig({ reflectEnabled: value })
                  }), t('settings.reflectHint')),
                  row(t('settings.quality'), input(config.qualityCommand || '', function (value) {
                    saveConfig({ qualityCommand: value })
                  }, { width: 260, placeholder: t('settings.qualityPlaceholder') }), t('settings.qualityHint')),
                  row(t('settings.qualityTaskOnly'), toggle(config.qualityOnlyWhenTask !== false, function (value) {
                    saveConfig({ qualityOnlyWhenTask: value })
                  }), t('settings.qualityTaskOnlyHint')),
                  row(t('settings.coding'), toggle(config.codingMode !== false, function (value) {
                    saveConfig({ codingMode: value })
                  }), t('settings.codingHint')),
                  row(t('settings.thinking'), toggle(config.leanThinking !== false, function (value) {
                    saveConfig({ leanThinking: value })
                  }), t('settings.thinkingHint')),
                  row(t('settings.scope'), toggle(config.scopeDeclare !== false, function (value) {
                    saveConfig({ scopeDeclare: value })
                  }), t('settings.scopeHint')),
                  row(t('settings.distill'), toggle(config.distillWithLlm === true, function (value) {
                    saveConfig({ distillWithLlm: value })
                  }), t('settings.distillHint')),
                  row(t('settings.compact'), toggle(Number(config.compactAtPressure) > 0, function (value) {
                    saveConfig({ compactAtPressure: value ? 0.5 : 0 })
                  }), t('settings.compactHint')),
                  row(t('settings.autoContinue'), toggle(config.autoContinue !== false, function (value) {
                    saveConfig({ autoContinue: value })
                  })),
                  row(
                    t('settings.cap'),
                    input(String(config.injectTokenCap || 2400), function (value) {
                      var parsed = Number(value)
                      if (Number.isFinite(parsed) && parsed >= 200) saveConfig({ injectTokenCap: parsed })
                    }, { width: 100 }),
                  ),
                  row(t('settings.auxProvider'), input(String(config.auxProvider || ''), function (value) {
                    saveConfig({ auxProvider: String(value || '').trim() })
                  }, { width: 160 })),
                  row(t('settings.auxModel'), input(String(config.auxModel || ''), function (value) {
                    saveConfig({ auxModel: String(value || '').trim() })
                  }, { width: 160 }), t('settings.auxHint')),
                )
              : null,
            notice ? h('div', { style: { fontSize: 12, color: C.sub, marginTop: 10 } }, notice) : null,
          )
        }

        // --------------------------------------------------------- registrations
        ctx.inject(['sidebarRightTabs'], function (child) {
          child.effect(function () {
            var tabs = child.get ? child.get('sidebarRightTabs') : child.sidebarRightTabs
            if (!tabs || typeof tabs.register !== 'function') return function () {}
            return tabs.register({
              id: 'powerdsh',
              kind: 'powerdsh',
              keepMounted: true,
              priority: 'extension',
              title: function () {
                return t('tab.title')
              },
              guide: [
                {
                  id: 'powerdsh',
                  order: 60,
                  title: function () {
                    return t('tab.title')
                  },
                },
              ],
            })
          })
        })

        ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register(
            {
              name: 'sidebar.right.pane.tab',
              key: 'powerdsh',
              inject: function (sessionId) {
                return { sessionId: sessionId }
              },
            },
            MemoryBoard,
          )
        })

        ctx.slots.inject('sidebar.right.pane.tab.title', function () {
          return ctx.slots.register(
            {
              name: 'sidebar.right.pane.tab.title',
              key: 'powerdsh',
              inject: function (sessionId) {
                return { sessionId: sessionId }
              },
            },
            BoardTitle,
          )
        })

        ctx.slots.inject('conversation.input.left', function () {
          return ctx.slots.register(
            { name: 'conversation.input.left', id: 'powerdsh-toggle', order: 20, locale: NS },
            ToggleButton,
          )
        })

        ctx.slots.inject('conversation.input.left', function () {
          return ctx.slots.register(
            { name: 'conversation.input.left', id: 'powerdsh-continue-mode', order: 21, locale: NS },
            ContinueConsentButton,
          )
        })

        ctx.slots.inject('conversation.composer.dock', function () {
          return ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'powerdsh-status', order: 900, locale: NS },
            DockStatus,
          )
        })

        ;['pdsh_project', 'pdsh_task_start', 'pdsh_task_done', 'pdsh_fanout', 'pdsh_memory_search', 'pdsh_memory_get'].forEach(function (tool) {
          ctx.slots.inject('tool.call.toolview', function () {
            return ctx.slots.register({ name: 'tool.call.toolview', key: tool, locale: NS }, PowerdshToolView)
          })
        })

        ctx.slots.inject('conversation.chat.markdown.fence', function () {
          return ctx.slots.register(
            { name: 'conversation.chat.markdown.fence', id: 'powerdsh-fence', key: 'pdsh', order: 0 },
            PdshFence,
          )
        })

        ctx.slots.inject('conversation.composer.dock', function () {
          return ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'powerdsh-continue', order: 901, locale: NS },
            ContinuationRunner,
          )
        })

        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: 'powerdsh',
              order: 26,
              locale: NS,
              label: function () {
                return t('settings.title')
              },
            },
            SettingsPage,
          )
        })
      },
    }
  },
})
