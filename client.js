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

// Module scope, because these pure helpers are tested directly and the factory's
// locals are not reachable from out here.
var GRAPH_CANVAS_MIN_W = 320
var GRAPH_CANVAS_MIN_H = 300
var GRAPH_ZOOM_MIN = 0.4
var GRAPH_ZOOM_MAX = 5

/**
 * Canvas size for the graph, in CSS pixels.
 *
 * The picture used to be laid out in 320×300 and drawn with `width:100%`: inside a
 * wide board pane the browser scales that up ~3×, so an 8px caption rendered ~24px
 * and every sentence landed on its neighbours. Sizing the canvas by the node count
 * gives a cell big enough for a caption at 1:1; zoom covers what is still dense.
 */
function pdshGraphCanvas(count, options) {
  var opts = options || {}
  var cell = Number(opts.cell) > 0 ? Number(opts.cell) : 132
  var minWidth = Number(opts.minWidth) > 0 ? Number(opts.minWidth) : GRAPH_CANVAS_MIN_W
  var minHeight = Number(opts.minHeight) > 0 ? Number(opts.minHeight) : GRAPH_CANVAS_MIN_H
  var total = Math.max(1, Math.floor(Number(count) || 0))
  var side = Math.max(1, Math.ceil(Math.sqrt(total)))
  return {
    width: Math.max(minWidth, side * cell),
    height: Math.max(minHeight, side * Math.round(cell * 0.84)),
  }
}

/**
 * Which captions may be drawn — decided by collision, not by hope.
 *
 * Ranked by degree (the busy nodes are the ones worth reading first), each box is
 * placed only when it overlaps nothing already placed and stays inside the canvas.
 * A skipped node still shows its caption while hovered, so nothing is lost.
 */
function pdshGraphLabelPlan(items, options) {
  var opts = options || {}
  var fontSize = Number(opts.fontSize) > 0 ? Number(opts.fontSize) : 11
  var maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 12
  var width = Number(opts.width) > 0 ? Number(opts.width) : GRAPH_CANVAS_MIN_W
  var height = Number(opts.height) > 0 ? Number(opts.height) : GRAPH_CANVAS_MIN_H
  var gap = Number(opts.gap) >= 0 ? Number(opts.gap) : 3
  var list = Array.isArray(items) ? items : []
  var ranked = list.slice().sort(function (a, b) {
    var left = Number(a && a.degree) || 0
    var right = Number(b && b.degree) || 0
    if (right !== left) return right - left
    return String(a && a.id) < String(b && b.id) ? -1 : String(a && a.id) > String(b && b.id) ? 1 : 0
  })
  var placed = []
  var shown = []
  for (var index = 0; index < ranked.length; index += 1) {
    var item = ranked[index] || {}
    var text = pdshGraphLabel(item.title, maxChars)
    if (!text) continue
    var boxWidth = Array.from(text).length * fontSize * 0.64 + 4
    var boxHeight = fontSize + 2
    var radius = Number(item.radius) > 0 ? Number(item.radius) : 5
    var box = { x: (Number(item.x) || 0) - boxWidth / 2, y: (Number(item.y) || 0) + radius + 3, w: boxWidth, h: boxHeight }
    if (box.x < 0 || box.x + box.w > width || box.y + box.h > height) continue
    var collides = false
    for (var other = 0; other < placed.length; other += 1) {
      var taken = placed[other]
      if (box.x < taken.x + taken.w + gap && taken.x < box.x + box.w + gap && box.y < taken.y + taken.h + gap && taken.y < box.y + box.h + gap) {
        collides = true
        break
      }
    }
    if (collides) continue
    placed.push(box)
    shown.push(item.id)
  }
  return shown
}

/** Clamp a zoom factor: the board must never zoom itself into a blank or a blur. */
function pdshGraphZoom(current, factor, options) {
  var opts = options || {}
  var min = Number(opts.min) > 0 ? Number(opts.min) : GRAPH_ZOOM_MIN
  var max = Number(opts.max) > 0 ? Number(opts.max) : GRAPH_ZOOM_MAX
  var value = Number(current)
  var applied = Number(factor)
  if (!(value > 0) || !Number.isFinite(value)) value = 1
  if (!(applied > 0) || !Number.isFinite(applied)) applied = 1
  var next = value * applied
  if (!Number.isFinite(next) || next <= 0) next = value
  return Math.round(Math.min(max, Math.max(min, next)) * 1000) / 1000
}

/** Frame the whole graph inside the visible box — the 'reset' view. */
function pdshGraphFit(width, height, viewWidth, viewHeight, options) {
  var opts = options || {}
  var padding = Number(opts.padding) >= 0 ? Number(opts.padding) : 0
  var canvasWidth = Number(width) > 0 ? Number(width) : 0
  var canvasHeight = Number(height) > 0 ? Number(height) : 0
  var visibleWidth = Number(viewWidth) > 0 ? Number(viewWidth) : canvasWidth
  var visibleHeight = Number(viewHeight) > 0 ? Number(viewHeight) : canvasHeight
  // The reset view never shrinks the picture: captions are drawn at 1:1, and a
  // shrunken graph is exactly the unreadable thing being fixed. If the canvas is
  // bigger than the pane, it is centred and the drag/zoom controls cover the rest.
  var floor = Number(opts.minZoom) > 0 ? Number(opts.minZoom) : 1
  var ceiling = Number(opts.maxZoom) > 0 ? Number(opts.maxZoom) : GRAPH_ZOOM_MAX
  var zoom = 1
  if (canvasWidth > 0 && canvasHeight > 0 && visibleWidth > 0 && visibleHeight > 0) {
    zoom = Math.min((visibleWidth - padding * 2) / canvasWidth, (visibleHeight - padding * 2) / canvasHeight)
  }
  zoom = Math.max(floor, Math.min(ceiling, zoom))
  var clamped = pdshGraphZoom(zoom, 1)
  return { zoom: clamped, x: (visibleWidth - canvasWidth * clamped) / 2, y: (visibleHeight - canvasHeight * clamped) / 2 }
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

/** How many nodes the board asks for; the header must not present it as a total.
 * 200：解除旧版 50 条上限（50 条之外的记忆在看板上根本看不到），仍留一层渲染护栏。
 */
var PDSH_BOARD_LIMIT = 200

/**
 * Two style shorthands for the board's list geometry.
 *
 * The board lives in a sidebar pane, so every text cell can be arbitrarily
 * long: summaries carry file paths, tags can be URLs, ids are long. A flex
 * child refuses to shrink below its content without a zero min-width, and an
 * unbreakable word (path, URL) pushes the pane into a horizontal scrollbar.
 * Uneven row heights are what "the board looks messy" means on screen, so the
 * title and summary are clamped to a fixed line count and the full text stays
 * in the title tooltip.
 *
 * Pure and at module scope so the node harness can assert the exact
 * properties instead of trusting a screenshot.
 */
function pdshWrapStyle(extra) {
  return Object.assign({ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }, extra || {})
}

/** Clamp a block to N lines so every row in the list has the same shape. */
function pdshClampStyle(lines) {
  var n = Number(lines) > 0 ? Math.floor(Number(lines)) : 1
  return { display: '-webkit-box', WebkitLineClamp: n, WebkitBoxOrient: 'vertical', overflow: 'hidden' }
}

/**
 * 会议行：列表与页头都只用这一个形状，所以它是纯函数、可断言。
 *
 * 数字一律夹到非负整数（接口偶尔给字符串或缺字段）；议题取字符串；状态只有
 * open / closed，未知状态当 open——宁可显示成进行中，也不要让一行因为脏数据消失。
 */
function pdshMeetingRow(meeting) {
  var m = meeting || {}
  var count = function (value) {
    var number = Number(value)
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
  }
  return {
    id: String(m.id === undefined || m.id === null ? '' : m.id),
    topic: String(m.topic === undefined || m.topic === null ? '' : m.topic).trim() || '（未填议题）',
    status: m.status === 'closed' ? 'closed' : 'open',
    statements: count(m.statements),
    decisions: count(m.decisions),
    actions: count(m.actions),
  }
}

/**
 * 工单看板的五列，顺序与 host 侧状态机一致；空列也保留。
 */
var PDSH_TICKET_STATUSES = ['open', 'doing', 'review', 'done', 'blocked']

/** 状态 → locale key；未知状态按 open，宁可显示成未开始，也不让一行消失。 */
var PDSH_TICKET_LABEL_KEYS = {
  open: 'ticket.status.open',
  doing: 'ticket.status.doing',
  review: 'ticket.status.review',
  done: 'ticket.status.done',
  blocked: 'ticket.status.blocked',
}

function pdshTicketStatusKey(status) {
  return Object.prototype.hasOwnProperty.call(PDSH_TICKET_LABEL_KEYS, status)
    ? PDSH_TICKET_LABEL_KEYS[status]
    : PDSH_TICKET_LABEL_KEYS.open
}

/**
 * 工单卡片与详情的唯一形状：缺字段全归一，备注只留 {at, text}。
 *
 * 纯函数，面板与探针断言同一份形状；host 偶尔给 null 或字符串时，渲染不炸、
 * 也不会让一张有内容的卡因为一个脏字段消失。
 */
function pdshTicketCard(ticket) {
  var t = ticket && typeof ticket === 'object' ? ticket : {}
  var text = function (value) {
    return value === undefined || value === null ? '' : String(value).trim()
  }
  var notes = Array.isArray(t.notes) ? t.notes : []
  return {
    id: text(t.id),
    title: text(t.title) || '（未填内容）',
    status: Object.prototype.hasOwnProperty.call(PDSH_TICKET_LABEL_KEYS, t.status) ? String(t.status) : 'open',
    owner: text(t.owner),
    priority: text(t.priority) || 'P2',
    source: text(t.source),
    createdAt: text(t.createdAt),
    updatedAt: text(t.updatedAt),
    notes: notes
      .filter(function (note) {
        return note && typeof note === 'object'
      })
      .map(function (note) {
        return { at: text(note.at), text: text(note.text) }
      })
      .filter(function (note) {
        return note.text !== ''
      }),
  }
}

/**
 * ticket.list 的 payload → 五列（每列 {status, tickets}）。
 *
 * 优先用 host 给的 board（列顺序与空列由 host 定），没有就按 tickets 自己分组；
 * 两边都坏时仍返回五列空列——看板少一列会让人以为那个状态不存在。
 */
function pdshTicketBoard(payload) {
  var source = payload && typeof payload === 'object' ? payload : {}
  var rows = Array.isArray(source.tickets) ? source.tickets : []
  var given = Array.isArray(source.board) ? source.board : null
  return PDSH_TICKET_STATUSES.map(function (status) {
    var column = null
    if (given) {
      for (var i = 0; i < given.length; i += 1) {
        if (given[i] && given[i].status === status) {
          column = given[i]
          break
        }
      }
    }
    var tickets
    if (column && Array.isArray(column.tickets)) tickets = column.tickets
    else if (!given) {
      tickets = rows.filter(function (row) {
        return row && row.status === status
      })
    } else tickets = []
    return { status: status, tickets: tickets }
  })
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

/**
 * Flatten the strings inside a tool-result block for payload sniffing.
 * Kept at module scope so the vm sandbox can unit-test it directly.
 */
function pdshCollectStrings(value, out, depth) {
  if (out.length > 40 || depth > 4 || value === null || value === undefined) return out
  if (typeof value === 'string') {
    if (value.length) out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (var i = 0; i < value.length; i += 1) pdshCollectStrings(value[i], out, depth + 1)
    return out
  }
  if (typeof value === 'object') {
    var keys = Object.keys(value)
    for (var k = 0; k < keys.length; k += 1) pdshCollectStrings(value[keys[k]], out, depth + 1)
  }
  return out
}

function pdshParseJsonStrings(strings) {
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

/**
 * Extract our own tool JSON from a `tool.call.toolview` block. A settled call
 * carries BOTH the recorded args (`call.argsRaw`) and the result
 * (`content[*].text`); both are JSON objects. Prefer the result body so an
 * IssueCard sees `{ issue }` instead of the arguments object.
 */
function pdshPayloadOf(props) {
  var block = props && props.block
  if (!block) return null
  if (Array.isArray(block.content)) {
    var fromResult = pdshParseJsonStrings(pdshCollectStrings({ content: block.content }, [], 0))
    if (fromResult) return fromResult
  }
  return pdshParseJsonStrings(pdshCollectStrings(block, [], 0))
}

// 用户在输入框上方的决策卡点「稍后」后，按 session 记住忽略过的 issue id。
// 历史遗留的 open issue 不该每次开面板都弹出来挡视线。
function pdshDismissedIssues(sessionId) {
  try {
    return JSON.parse(localStorage.getItem('pdsh-dismissed-issues-' + sessionId) || '[]')
  } catch (error) { return [] }
}
function pdshDismissIssues(sessionId, ids) {
  try {
    var list = pdshDismissedIssues(sessionId)
    ids.forEach(function (id) { if (list.indexOf(id) < 0) list.push(id) })
    localStorage.setItem('pdsh-dismissed-issues-' + sessionId, JSON.stringify(list))
  } catch (error) { /* localStorage 不可用时忽略 */ }
}

/**
 * 决策卡选项归一化（离线可测）：过滤掉历史数据里 "[object Object]" 这类
 * 无法显示的字符串，去重，保证卡片上每一条都是可读文本。host 侧 createIssue
 * 已把对象选项转成文本；这里再兜一层，是为了让旧数据（已落盘的坏选项）也能
 * 显示——否则用户看到三个一模一样的 "[object Object]"，没法点。
 */
function pdshIssueOptions(list) {
  if (!Array.isArray(list)) return []
  var out = []
  for (var i = 0; i < list.length; i += 1) {
    var raw = list[i]
    var text = typeof raw === 'string' ? raw.trim() : ''
    if (!text || text === '[object Object]' || text === 'undefined' || text === 'null') continue
    if (out.indexOf(text) < 0) out.push(text)
  }
  return out
}

/**
 * 提示音：纯函数部分（离线可测）。
 *
 * 内置音效不用音频文件，走 Web Audio 合成——每个 preset 是一串音符
 * {freq, at, dur, wave}。不同事件在同一 preset 上做轻微变体（error 降调、
 * issue 双音），让人不看屏幕也能分辨「回复完了」和「要我拍板」。
 */
var PDSH_SOUND_EVENTS = ['turn-complete', 'issue', 'decision', 'consent', 'task-done', 'error']
var PDSH_SOUND_PRESETS = ['chime', 'bell', 'click', 'pop', 'custom', 'none']

/** 能力增强：运行时校验可用性一行摘要（缺工具时如实说缺什么）。 */
function pdshUiRuntimeLine(data) {
  var rt = data && data.uiStudio && data.uiStudio.runtime
  if (!rt) return ''
  var parts = []
  if (rt.qml && rt.qml.available) parts.push('QML · ' + (rt.qml.loadable ? 'qmllint + 加载' : 'qmllint'))
  if (rt.tkinter && rt.tkinter.available) parts.push('Tkinter · py_compile')
  if (rt.flutter && rt.flutter.available) parts.push('Flutter · dart analyze')
  if (rt.html && rt.html.available) parts.push('HTML · CDP')
  return parts.length ? '可用：' + parts.join(' / ') : '运行时：一个都没找到'
}

/** 默认勾选的事件：需要用户注意的时刻大多默认响，出错与拍板尤其不能静默。 */
function pdshSoundDefaultKinds() {
  return {
    'turn-complete': true,
    issue: true,
    decision: true,
    consent: true,
    'task-done': true,
    error: true,
  }
}

/** 漫游分组标题旁的一行摘要：关着就写「关」，开着就写「开 · 今日节点 N」。 */
function pdshRoamSummary(info) {
  if (!info || info.enabled !== true) return '关'
  return '开 · 今日写节点 ' + Number(info.nodesToday || 0) + ' · 已看 ' + Number(info.seen || 0)
}

/** 漫游状态行：只报事实（今日预算、节点、深挖、待处理），不塞大段台账。 */
function pdshRoamLine(info) {
  if (!info) return '—'
  var rem = info.remaining || {}
  var fmt = function (n) {
    n = Number(n || 0)
    if (n >= 1048576) return (Math.round(n / 104857.6) / 10) + ' MB'
    return Math.round(n / 1024) + ' KB'
  }
  return [
    '请求 ' + Number(info.requestsToday || 0) + '/' + Number(rem.requestsLeft || 0) + ' 余',
    '正文 ' + fmt(info.bytesToday) + '（余 ' + fmt(rem.bytesLeft) + '）',
    '写节点 ' + Number(info.nodesToday || 0),
    '深挖 ' + Number(info.deepUsedToday || 0) + '/' + Number(info.deepBudget || 0),
    '待派 ' + Number(info.pendingDeep || 0),
    '已看 ' + Number(info.seen || 0),
  ].join(' · ')
}

/** 自动回归与预算的只读状态摘要：Fold 标题旁与状态行共用，无数据时给 '-'。 */
function pdshAutoStatusLine(info, t) {
  var dash = '-'
  var reg = (info && info.regression) || null
  var bud = (info && info.budget) || null
  var dig = (info && info.digest) || null
  var regText = dash
  if (reg) {
    regText = [
      t('settings.autoRegStatus') + ' ' + (reg.status || dash),
      t('settings.autoRegRound') + ' ' + (reg.round === undefined ? dash : Number(reg.round)),
      t('settings.autoRegGreen') + ' ' + (reg.consecutiveGreen === undefined ? dash : Number(reg.consecutiveGreen)),
    ].join(' · ')
  }
  var budText = dash
  if (bud) {
    var used = bud.lastUsed || bud.used || {}
    var rem = bud.remaining || {}
    var fmt = function (v) {
      return v === undefined || v === null ? dash : String(v)
    }
    budText = [
      t('settings.autoBudgetUsed') + ' ' + fmt(used.tokens) + ' ' + t('settings.autoRemain') + ' ' + fmt(rem.tokens),
      t('settings.autoBudgetCallsShort') + ' ' + fmt(used.calls) + ' ' + t('settings.autoRemain') + ' ' + fmt(rem.calls),
      t('settings.autoBudgetYuanShort') + ' ' + fmt(used.yuan) + ' ' + t('settings.autoRemain') + ' ' + fmt(rem.yuan),
    ].join(' · ')
  }
  var digText = dig && dig.generatedAt ? String(dig.generatedAt) : dash
  return [
    t('settings.autoRegSummary') + ' ' + regText,
    t('settings.autoBudgetSummary') + ' ' + budText,
    t('settings.autoDigestLast') + ' ' + digText,
  ].join(' · ')
}

/** 事件 kind（带连字符）→ 字典键名（驼峰：键名不允许连字符）。 */
function pdshSoundKey(kind) {
  return String(kind ?? '').replace(/-([a-z])/g, function (m, c) { return c.toUpperCase() })
}

/** 某一类事件该不该响：总开关 + 逐事件勾选，两道闸。 */
function pdshSoundShouldPlay(kind, config, local) {
  if (!config || config.soundEnabled === false) return false
  var preset = String(config.soundPreset ?? 'chime')
  if (preset === 'none') return false
  var kinds = (local && local.kinds) || pdshSoundDefaultKinds()
  return kinds[kind] !== false
}

/** 合成音符序列：preset 决定音色，kind 决定变体。freq=0 表示静默间隔。 */
function pdshSoundTones(preset, kind) {
  var base = {
    chime: [[880, 0], [1174.66, 0.11]],
    bell: [[659.25, 0], [987.77, 0.13], [1318.51, 0.26]],
    click: [[1200, 0]],
    pop: [[420, 0]],
  }[preset] || [[880, 0]]
  var tones = base.map(function (t) { return { freq: t[0], at: t[1], dur: 0.16, wave: 'sine' } })
  if (kind === 'error') {
    tones = [{ freq: 330, at: 0, dur: 0.22, wave: 'triangle' }, { freq: 247, at: 0.16, dur: 0.3, wave: 'triangle' }]
  } else if (kind === 'issue' || kind === 'decision' || kind === 'consent') {
    tones = tones.concat([{ freq: tones[tones.length - 1].freq * 1.25, at: 0.28, dur: 0.14, wave: 'sine' }])
  } else if (kind === 'task-done') {
    tones = [{ freq: 523.25, at: 0, dur: 0.14, wave: 'sine' }, { freq: 783.99, at: 0.12, dur: 0.14, wave: 'sine' }, { freq: 1046.5, at: 0.24, dur: 0.22, wave: 'sine' }]
  } else if (preset === 'click' || preset === 'pop') {
    tones[0].wave = preset === 'pop' ? 'triangle' : 'square'
  }
  return tones
}

/** 本地配置（事件勾选 + 自定义音频 data URL）读写，坏值回落默认。 */
function pdshSoundLocalKey() { return 'pdsh-sound-local' }
function pdshSoundLoadLocal() {
  var fallback = { kinds: pdshSoundDefaultKinds(), customDataUrl: '' }
  try {
    var raw = JSON.parse(localStorage.getItem(pdshSoundLocalKey()) || 'null')
    if (!raw || typeof raw !== 'object') return fallback
    var kinds = pdshSoundDefaultKinds()
    if (raw.kinds && typeof raw.kinds === 'object') {
      PDSH_SOUND_EVENTS.forEach(function (k) { if (typeof raw.kinds[k] === 'boolean') kinds[k] = raw.kinds[k] })
    }
    return { kinds: kinds, customDataUrl: typeof raw.customDataUrl === 'string' ? raw.customDataUrl : '' }
  } catch (error) { return fallback }
}
function pdshSoundSaveLocal(local) {
  try { localStorage.setItem(pdshSoundLocalKey(), JSON.stringify(local)) } catch (error) { /* 无痕模式忽略 */ }
}

// 配置作用域记在浏览器本地：全局默认 or 仅本项目，跟随这个人而不是某个项目。
function pdshLoadConfigScope() {
  try { return localStorage.getItem('pdsh-config-scope') === 'global' ? 'global' : 'project' } catch (error) { return 'project' }
}
function pdshSaveConfigScope(scope) {
  try { localStorage.setItem('pdsh-config-scope', scope === 'global' ? 'global' : 'project') } catch (error) { /* 无痕模式忽略 */ }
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
      'tab.title': 'PowerDSH',
      'panel.board': '看板',
      'panel.meetings': '会议室',
      'panel.tickets': '工单',
      'meeting.title': '会议室',
      'meeting.total': '{n} 场',
      'meeting.counts': '{s} 发言 · {d} 决议 · {a} 行动项',
      'meeting.refresh': '刷新',
      'meeting.empty': '还没有会议。让主线开会：pdsh_meeting {action:"open", topic:"…"}',
      'meeting.error': '读取失败',
      'meeting.open': '进行中',
      'meeting.closed': '已结束',
      'meeting.topic': '议题',
      'meeting.agenda': '议程',
      'meeting.roles': '参与者',
      'meeting.speeches': '发言',
      'meeting.decisions': '决议',
      'meeting.actions': '行动项',
      'meeting.summary': '结论',
      'meeting.subagent': '子智能体',
      'meeting.selfplay': '自演',
      'meeting.nospeech': '（还没有发言）',
      'meeting.nodecision': '（未收敛）',
      'meeting.noaction': '（无）',
      'ticket.title': '工单',
      'ticket.total': '{n} 张',
      'ticket.refresh': '刷新',
      'ticket.empty': '还没有工单。会议行动项可以派成工单：pdsh_ticket {action:"dispatch"}',
      'ticket.error': '读取失败',
      'ticket.columnEmpty': '（空）',
      'ticket.owner': '负责人',
      'ticket.id': '编号',
      'ticket.status': '状态',
      'ticket.priority': '优先级',
      'ticket.source': '来源会议',
      'ticket.createdAt': '创建',
      'ticket.updatedAt': '更新',
      'ticket.notes': '备注',
      'ticket.noNotes': '（还没有备注）',
      'ticket.status.open': '未开始',
      'ticket.status.doing': '进行中',
      'ticket.status.review': '待验收',
      'ticket.status.done': '已完成',
      'ticket.status.blocked': '已阻塞',
      'toggle.on': 'PowerDSH 已开',
      'toggle.off': 'PowerDSH 已关',
      'toggle.hint': '开关本项目记忆的检索注入与每轮快照',
      'recall.do': '撤回',
      'recall.done': '已撤回',
      'recall.hint': '从后续模型上下文里撤掉这条消息（session 日志仍保留）',
      'recall.undo': '恢复这条消息',
      'pause.title': '强制暂停',
      'pause.hint': '立即中断当前正在生成的一轮（等同于 Esc Esc）',
      'pause.busy': '当前没有在跑的生成',
      'style.card': '卡片视图',
      'style.code': '原始代码',
      'style.hint': '在可视化卡片和原始代码块之间切换',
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
      'board.scopeProject': '项目记忆',
      'board.scopeGlobal': '全局记忆',
      'board.scopeGlobalHint': '跨项目共享的经验，存在 ~/.dsh/powerdsh/nodes',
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
      'board.shown': '已显示 {n} 条',
      'board.shownCap': '已显示 {n} 条（上限，可能还有更多）',
      'board.project': '项目',
      'board.noProject': '尚未绑定任何项目。到「设置 → PowerDSH」指定项目根目录。',
      'board.detail': '节点详情',
      'board.back': '返回列表',
      'board.health': '索引健康',
      'board.healthOk': '一致',
      'board.healthBad': '不一致',
      'board.list': '清单',
      'board.graph': '关系图',
      'board.zoomIn': '放大',
      'board.zoomOut': '缩小',
      'board.zoomReset': '重置',
      'board.graphHint': '连线＝同一任务或共享标签；滚轮缩放、拖动平移，点节点看正文。',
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
      'settings.groupGuard': '系统负载保护（防假死/卡顿）',
      'settings.guard': '开启系统负载护栏',
      'settings.guardHint': '可用内存偏低时暂停自动续推、限制并发命令与桌面操作，并在系统提示里提醒一次只做一件事；读不到内存指标时退回综合判定，不影响功能。',
      'settings.guardNow': '当前负载',
      'settings.guardLoad': '每核负载阈值',
      'settings.guardMem': '可用内存低于',
      'settings.guardMaxExec': '每工作区并发命令',
      'settings.guardMaxExecGlobal': '跨工作区并发总上限',
      'settings.guardMaxDesktop': '每工作区并发桌面操作',
      'settings.guardHint2': '判定以可用内存为准：只有内存低于阈值才判"忙"，负载与 IO 只在内存也吃紧时加重（磁盘慢是常态，不该误拦）。并发按工作区各分一份配额，另有跨工作区总上限兜底——一个工作区的长命令不会再让其它工作区干等。',
      'settings.groupRepeat': '重复熔断（防模型自己转圈）',
      'settings.repeat': '开启重复输出 / 重复思考熔断',
      'settings.repeatHint': '模型在一次生成内部把同一段话复读时，在流式阶段就掐断这一轮，并排一条「不复述、直接给结论」的恢复轮次；这一轮不蒸馏、不叠普通续推。思考通道的阈值比输出宽，避免误杀正常的反复引用。恢复次数可自定义，模型恢复正常输出后计数自动归零。',
      'settings.repeatNow': '当前状态',
      'settings.repeatOutput': '输出连续重复几次算复读',
      'settings.repeatThinking': '思考连续重复几次算复读',
      'settings.repeatRecoveryMax': '熔断后最多恢复几轮（0 = 不再恢复）',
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
      'settings.computer': '桌面省 token',
      'settings.computerHint': '装了 computer-use 插件时注入「先读文本后截图」的规则；最近有过桌面活动才展开成完整段，没有桌面任务时几乎不占 token。',
      'settings.computerBudget': '桌面截图预算',
      'settings.computerBudgetHint': '一段桌面任务允许的截图张数；超出先问人。',
      'settings.section.overview': '概况',
      'settings.section.desktop': '桌面更新',
      'settings.groupProject': '项目与任务',
      'settings.groupMemory': '记忆与注入',
      'settings.groupAutoConsolidate': '记忆自动合并（关联小点 → 大点）',
      'settings.autoConsolidate': '自动合并关联小点',
      'settings.autoConsolidateHint': '存完记忆后，把主题相近的小点再蒸馏成一条大点：检索只回大点、注入目录与取全文都更省。旧小点不删，标 superseded 仍可追溯。属于记忆机制本身，不是附加功能。',
      'settings.autoConsolidateMinGroup': '至少几条小点才合并',
      'settings.autoConsolidateMinGroupHint': '同批关联小点少于这个数说明还没堆积，先不合并。默认 3。',
      'settings.autoConsolidateThreshold': '主题关联阈值',
      'settings.autoConsolidateThresholdHint': '按标题/摘要/标签的主题相关度判定「关联」；越高越严格。默认 0.15。',
      'settings.autoConsolidateMaxGroups': '每次最多合并几组',
      'settings.autoConsolidateMaxGroupsHint': '单次自动合并的组数上限，避免一次压太多、写太久。默认 4。',
      'settings.autoConsolidateModel': '用模型再蒸馏（花模型钱）',
      'settings.autoConsolidateModelHint': '打开后对大点做一次语义重写（只许压缩，逐行回查，过不了退回机械路径）；默认关 = 纯机械合并，零模型调用。',
      'settings.autoConsolidateNow': '立即合并一次',
      'settings.autoConsolidateDone': '已把 {groups} 组关联小点合并成大点，压掉 {nodes} 个小点',
      'settings.autoConsolidateNone': '本轮没有可合并的关联小点',
      'settings.groupRules': '规则、工作流与全局记忆',
      'settings.groupSound': '提示音',
      'settings.soundEnabled': '需要你注意时响一声',
      'settings.soundEnabledHint': '一轮回复完成、弹出决策卡/续推确认、任务收尾、出错时响。事件可逐项勾选。',
      'settings.soundPreset': '内置音效',
      'settings.soundPresetChime': '清脆（chime）',
      'settings.soundPresetBell': '铃声（bell）',
      'settings.soundPresetClick': '咔哒（click）',
      'settings.soundPresetPop': '啵（pop）',
      'settings.soundPresetCustom': '自定义音频',
      'settings.soundPresetNone': '不响',
      'settings.soundVolume': '音量（0–1）',
      'settings.soundVolumeHint': '0=静音，1=最响。内置音效与自定义音频都按这个音量。',
      'settings.soundEvents': '响铃时机',
      'settings.soundEventsHint': '勾选哪些事件需要提示音；默认全开。',
      'settings.soundEvent.turnComplete': '一轮回复完成',
      'settings.soundEvent.issue': '决策卡等你拍板',
      'settings.soundEvent.decision': '续推轮次用完的决策卡',
      'settings.soundEvent.consent': '续推待你确认',
      'settings.soundEvent.taskDone': '任务收尾',
      'settings.soundEvent.error': '出错 / 熔断',
      'settings.soundUpload': '自定义音频',
      'settings.soundUploadHint': '上传一个音频文件（≤2MB），选「自定义音频」后用它播放；存在浏览器本地。',
      'settings.soundUploaded': '已上传',
      'settings.soundUploadedHint': '已设置自定义音频。',
      'settings.soundTooLarge': '音频文件不能超过 2MB',
      'settings.soundClear': '清除',
      'settings.soundTest': '试听',
      'settings.soundTestGo': '试听一下',
      'settings.soundNoCustom': '还没上传自定义音频',
      'settings.groupSearch': '网络搜索（pdsh_search）',
      'settings.searchEnabled': '启用外部搜索',
      'settings.searchEnabledHint': '关掉后 pdsh_search 直接拒绝；这是全局开关。',
      'settings.searchWebEngine': '网页搜索引擎',
      'settings.searchWebEngineHint': 'auto=免 key 的 360+Bing 兜底；brave=强制走 Brave API，需先填 Brave key。',
      'settings.searchAcademicProvider': '学术库',
      'settings.searchAcademicProviderHint': 'crossref 默认免 key；openalex 2026 起按美元计费；arxiv 免 key；semanticscholar 无 key 会限流。',
      'settings.searchGithubType': 'GitHub 默认类型',
      'settings.searchLimit': '默认返回条数',
      'settings.searchTimeoutMs': '请求超时 (ms)',
      'settings.searchGithubKey': 'GitHub Token',
      'settings.searchBraveKey': 'Brave Search key',
      'settings.searchSemanticScholarKey': 'Semantic Scholar key',
      'settings.searchOpenAlexKey': 'OpenAlex key',
      'settings.searchKeyHint': 'key 存在 ~/.dsh/powerdsh/search.json（不进 git、不进备份）。留空并点保存即清除；环境变量优先级更高。掩码显示，绝不回显明文。',
      'settings.groupCoding': '编程与桌面',
      'settings.groupPrompt': '自定义提示词（Kilo Code 风格）',
      'settings.groupModel': '模型参数与思考',
      'settings.groupRetry': '请求重试',
      'settings.groupBackup': '备份与恢复',
      'settings.groupExtras': '附加功能',
      'settings.extrasQuote': '「这得加不少钱，先生。」',
      'settings.extrasQuoteFrom': '——《百万英镑》（The Million Pound Note, 1954）',
      'settings.craftXqc': '注入 xQc（xqcstack）手艺提示词',
      'settings.craftXqcHint': 'xQc 组：只注入 8 个 skill 的索引；开=注入索引并指引模型用 pdsh_file 读完整原文，关=不注入。改完下一轮生效，不用重启。',
      'settings.craftPoteto': '注入土豆姐（poteto / pstack）提示词',
      'settings.craftPotetoHint': '土豆姐组：只注入 60 个 skill 的索引；开=注入索引并指引模型用 pdsh_file 读完整原文，关=不注入。',
      'settings.craftBudget': '手艺提示词预算（tokens）',
      'settings.craftBudgetHint': '索引片段的 token 上限；超出的 skill 不进索引（原文仍在 prompts/ 里，用 pdsh_file 读）。',
      'settings.roamEnabled': '网络漫游（自动采集并蒸馏到全局记忆）',
      'settings.roamEnabledHint': '常驻循环：自己找话题（从记忆标签/标题派生种子，冷启动用兜底技术词）→ 搜 → 抓正文 → 机械抽取写记忆节点，不花模型钱。默认关；打开就自己跑，不用填查询词。',
      'settings.roamSeeds': '额外种子词（可选）',
      'settings.roamSeedsPlaceholder': '留空即可；想补充话题时每行一个词',
      'settings.roamSeedsSave': '保存种子词',
      'settings.roamSeedsHint': '留空 = 完全靠记忆派生 + 兜底技术词；填了会并进种子池一起轮转。',
      'settings.roamSeedsPerRound': '每轮搜几个种子',
      'settings.roamSeedsPerRoundHint': '每轮最多搜几个种子（默认 3）；搜过的种子下一轮自然换下一个。',
      'settings.roamInterval': '漫游间隔（分钟）',
      'settings.roamIntervalHint': '两轮之间的最短间隔，最小 1 分钟。',
      'settings.roamRequestsPerDay': '每日请求预算',
      'settings.roamRequestsPerDayHint': '每天最多发多少次搜索/抓取请求；到线就停。',
      'settings.roamBytesPerDay': '每日字节预算',
      'settings.roamBytesPerDayHint': '每天最多抓多少字节正文；到线就停。',
      'settings.roamFetchDepth': '每轮抓几条正文',
      'settings.roamFetchDepthHint': '每轮最多对前 N 条命中抓正文（抓正文是漫游里最贵的动作）。',
      'settings.roamDeepEnabled': '深挖（交给 Agent 深读）',
      'settings.roamDeepEnabledHint': '把过关的少数命中排给 Agent 深读一轮——只有这一项会花模型钱，且有独立的每日条数上限。默认关。',
      'settings.roamDeepBudget': '每日深挖条数',
      'settings.roamDeepBudgetHint': '每天最多投出几条深挖任务（独立于搜索/抓取预算）。',
      'settings.roamStatus': '漫游状态',
      'settings.roamStatusHint': '今日预算余量、写了几条节点、深挖用了几条、还有几条待派。产出与台账都在全局记忆（~/.dsh/powerdsh），不进任何工作区。',
      'settings.roamGate': '垃圾闸门',
      'settings.roamGateHint': '相关性分数或有效文本低于线的命中只记 seen 不写节点；写出的节点进全局记忆，检索可见但不占注入目录。',
      'settings.roamMinScoreShort': '分数≥',
      'settings.roamMinBodyShort': '文本≥字',
      'settings.roamRunNow': '立即漫游一轮',
      'settings.roamDeepNow': '派深挖',
      'settings.roamRan': '已跑一轮（结果看上方状态）',
      'settings.roamSkipped': '跳过',
      'settings.roamDeepSent': '已投出深挖任务：',
      'settings.roamDeepFailed': '深挖投递失败',
      'settings.saveRejected': '部分设置未被服务端接受（插件版本未更新，请重启宿主）',
      'settings.groupRoam': '网络漫游',
      'settings.roamPace': '节奏',
      'settings.roamIntervalShort': '间隔(分)',
      'settings.roamSeedsPerRoundShort': '每轮种子',
      'settings.roamFetchDepthShort': '抓正文',
      'settings.roamPaceHint': '每轮最多搜几个种子、对前几条命中抓正文（抓正文最耗流量）。',
      'settings.roamBudget': '每日预算',
      'settings.roamRequestsShort': '请求',
      'settings.roamBytesShort': '字节',
      'settings.roamBudgetHint': '每天最多发多少次请求、抓多少 MB 正文；到线自动停。',
      'settings.roamDeep': '深挖',
      'settings.roamDeepBudgetShort': '每日上限',
      'settings.roamDeepCompactHint': '把过关的少数命中交给 Agent 深读一轮（新建会话）。只有这一步花模型钱。',
      'settings.groupAuto': '自动回归与预算',
      'settings.groupMeetingEnforce': '强制使用会议室',
      'settings.meetingEnforce': '强制会议室与工单',
      'settings.meetingEnforceOn': '开：规划必须先开会、行动项必须派工单',
      'settings.meetingEnforceOff': '关',
      'settings.meetingEnforceHint': '开启后注入硬性流程：方案取舍/重大动作先 pdsh_multimind 或 pdsh_meeting 开会收敛决议，行动项一律 pdsh_ticket 派单跟踪并走完状态机；未收敛的会议与工单不算收尾。一句话能改完的小活可以直接做。',
      'settings.autoRegEnabled': '自动回归（人在回路旁）',
      'settings.autoRegEnabledHint': '人设目标与满意判据，模型自己跑判据 → 修正 → 再跑，不逐轮要人确认；僵局时停下交卡拍板，不自动回滚、不删数据。默认关。',
      'settings.autoRegCommand': '满意判据命令',
      'settings.autoRegCommandHint': '例如 npm test；每轮自动执行，退出码 0 算绿。',
      'settings.autoRegMaxRounds': '最大轮次',
      'settings.autoRegConsecutiveGreen': '连续绿轮数',
      'settings.autoRegNoProgressRounds': '无进展阈值',
      'settings.autoRegNumbersHint': '连续这么多轮全绿且无未修项即收敛；连续这么多轮无进展或超过最大轮次即停下交卡。',
      'settings.autoBudgetLimits': '预算真闸门',
      'settings.autoBudgetTokens': '本轮 token 上限',
      'settings.autoBudgetCalls': '模型调用上限',
      'settings.autoBudgetCallsShort': '调用',
      'settings.autoBudgetYuan': '估算金额上限（元）',
      'settings.autoBudgetYuanShort': '元',
      'settings.autoBudgetHint': '本轮 token / 模型调用 / 估算金额任一条到线即停，产出决策卡；0 = 该条不限（默认全关）。',
      'settings.autoDigestEnabled': '定时摘要',
      'settings.autoDigestEnabledHint': '按间隔在 host 常驻循环里把项目状态、成本、工单与记忆合成一页简报。默认关。',
      'settings.autoDigestInterval': '摘要间隔（分钟）',
      'settings.autoDigestHint': '两轮定时摘要的最短间隔，存毫秒；最小 1 分钟。',
      'settings.autoRunbookEnabled': '失败 → runbook 沉淀',
      'settings.autoRunbookEnabledHint': '同一失败指纹累计到阈值就自动沉淀一条排错条目，下次同类失败直接给已验证解法。默认关。',
      'settings.autoStatus': '只读状态摘要',
      'settings.autoStatusHint': '自动回归（状态/轮次/连续绿）、预算（本轮用量/剩余）、上次摘要时间；无数据时给 -。',
      'settings.autoRegSummary': '自动回归',
      'settings.autoRegStatus': '状态',
      'settings.autoRegRound': '轮次',
      'settings.autoRegGreen': '连续绿',
      'settings.autoBudgetSummary': '预算',
      'settings.autoBudgetUsed': 'token',
      'settings.autoBudgetCalls': '模型调用上限',
      'settings.autoBudgetYuan': '估算金额上限（元）',
      'settings.autoDigestLast': '上次摘要',
      'settings.autoRemain': '余',
      'settings.roamSeedsPlaceholder': '留空即可，话题自动从记忆找',
      'settings.groupEnhance': '能力增强',
      'settings.uiStudioEnabled': '大模型 UI 制作与验证',
      'settings.uiStudioEnabledHint': '把界面写成结构化 JSON 规格，由确定性代码渲染成目标框架源码（HTML / QML / Flutter / Tkinter），再用结构化规则与 DOM/a11y 自动验证；默认不截图。用 pdsh_ui_studio 调用。',
      'settings.uiStudioDom': '真实 DOM / a11y 验证（CDP，不截图）',
      'settings.uiStudioDomHint': '默认关 = 只跑离线静态验证（零外部依赖、零像素）；打开后才经 CDP 连本机已开浏览器做 DOM/a11y 求值，仍然不截图。',
      'settings.uiStudioAesthetic': '审美增强（18 份开源 UI 设计优化 skill）',
      'settings.uiStudioRuntime': '运行时校验（交给目标框架真实工具链）',
      'settings.uiStudioRuntimeHint': '默认关 = 零外部进程。打开后 build 会把源码真跑一遍：QML→qmllint+PyQt6 无头加载、Tkinter→py_compile、Flutter→dart analyze；缺工具如实报 unavailable，绝不把没跑成说成通过。仍然不截图。',
      'settings.uiStudioAestheticHint': '融合 18 份开源 UI 设计优化 skill（frontend-design / web-design-guidelines / impeccable / taste-skill / apple-design / design-system 等）：注入设计指引并识别 AI 模板脸、Web Interface Guidelines 反模式；只提醒不拦，用户点名的方向优先。',
      'settings.groupDesktop': '桌面更新',
      'settings.rulesTokens': '规则预算（tokens）',
      'settings.rulesTokensHint': '.pdsh/rules/*.md 与模式级规则合并后的注入上限，超出按行截断。',
      'settings.workflows': '工作流索引',
      'settings.workflowsHint': '把 .pdsh/workflows/*.md 的名字与一行说明注入系统提示；正文按需用 pdsh_workflow 取。',
      'settings.globalMemory': '全局记忆',
      'settings.globalMemoryHint': '注入 ~/.dsh/powerdsh/nodes 里的跨项目经验，与项目记忆分开算预算。',
      'settings.globalMemoryTokens': '全局记忆预算（tokens）',
      'settings.updateGuard': '屏蔽 DSH 更新',
      'settings.updateGuardHint': '桌面版只在 resources/app-update.yml 存在时才检查更新；屏蔽会把该文件改名（可随时恢复）。',
      'settings.updateBlocked': '当前：已屏蔽',
      'settings.updateOpen': '当前：开着',
      'settings.updateNotFound': '没找到桌面安装目录',
      'settings.customPrompt': '用户自定义提示词（Kilo Code 风格）',
      'settings.customPromptHint': '写进系统提示的「用户自定义指令」段（项目 .pdsh/prompt.md；全局版在 ~/.dsh/powerdsh/prompt.md）。空 = 不注入。',
      'settings.customPromptSave': '保存到项目',
      'settings.customPromptSaved': '已保存（{n} 字）',
      'settings.modelParams': '模型参数（空/0 = 不覆盖）',
      'settings.temperature': 'temperature',
      'settings.topP': 'topP',
      'settings.maxTokens': 'maxTokens',
      'settings.effort': '推理档位',
      'settings.modelParamsHint': '真正下发给模型请求；模式（.pdsh/modes/<name>.md）里的同名参数优先。',
      'settings.mode': '当前模式',
      'settings.modeHint': '角色定义与工具白名单来自 .pdsh/modes/<name>.md。可用：{list}',
      'settings.promptNone': '（无）',
      'settings.thinking': '简化思考',
      'settings.thinkingHint': '有结论就停、不重复论证、不空转；安全确认照常。',
      'settings.scope': '任务性质声明',
      'settings.scopeHint': '声明这是授权范围内的本地工程任务，减少空泛的安全话术；真实边界不放宽。',
      'settings.costSaved': '今日反事实省下',
 'settings.costRecent': '最近几轮',
 'settings.costRecentLine': '平均 入 {in} / 出 {out} · 缓存命中 {hit} · 最贵一轮 出 {top}',
 'settings.costRecentNone': '还没有轮次流水（这一版跑起来后才有）',
 'settings.retryTitle': '大模型请求自动重试（全局，写 ~/.dsh/powerdsh/retry.json）',
 'settings.retryEnabled': '断连自动重试',
 'settings.retryEnabledHint': '只接管断连类故障：先让内置重试跑完，只有它让出终态且不是死路时才追加退避重试。',
 'settings.retryAttempts': '最多重试次数',
 'settings.retryAttemptsHint': '填 0 = 一直试到成功（由下面的单场上限封顶）；死路（key 失效、订阅过期、欠费、401/403）永远不重试。',
 'settings.retryInitial': '首次退避 (ms)',
 'settings.retryDelayHint': '指数退避：每次乘倍数并带抖动，封顶到下一行的最大值；provider 给了 Retry-After 就听它的。',
 'settings.retryMax': '最大退避 (ms)',
 'settings.retryBudget': '单场事故上限 (分钟)',
 'settings.retryBudgetHint': '无限次模式靠这个封顶，避免一直撞同一个端点；0 = 不封顶。',
 'settings.retryStats': '本进程计数',
 'settings.retryTakeovers': '次接管',
 'settings.retryDeadEnds': '次死路跳过',
 'settings.retryExhausted': '次次数用完',
 'settings.backupTitle': '备份与恢复（记忆 + 任务）',
 'settings.backupNow': '立即备份',
 'settings.backupExport': '导出',
 'settings.backupExportWithPlugins': '导出（含插件本体）',
 'settings.backupPlugins': '要备份的插件',
 'settings.backupDir': '备份存放文件夹',
 'settings.backupDirHint': '相对项目根或绝对路径都行（例如 D:/backups/pdsh）；默认 .pdsh/backups，落在 .pdsh 里时不会进 git，也不会被打进快照自身。',
 'settings.backupPluginsHint': '勾选才进归档：没勾的插件不进 tar.gz，只留在清单里（恢复时仍会提示按版本装回）。',
 'settings.backupPickPlugin': '先勾选至少一个插件再导出本体',
 'settings.backupPickAll': '全选',
 'settings.backupPrune': '清理旧格式残留',
 'settings.backupPruneScan': '扫一下',
 'settings.backupPruneApply': '删除',
 'settings.backupPruneConfirm': '删除这些旧版插件附属包与坏包？新格式单包里没有它们，删掉不影响恢复。',
 'settings.backupPruneHint': '旧版分体的 pdsh-plugins-*.tar.gz 与读不出来的坏包只占地方；先扫再决定删。',
 'settings.backupPruneDone': '已删除文件',
 'settings.restartNeeded': '主机还跑着旧代码（路由不存在），重启 DSH 后再试',
 'settings.backupPickNone': '全不选',
 'settings.backupPluginCount': '含插件',
 'settings.backupPluginsShort': '个插件',
 'settings.backupHint': '把 .pdsh 里的记忆与任务数据打成 gzip 快照，落在 .pdsh/backups/ 且不进 git；同时记录 DSH 插件清单。',
 'settings.backupCheck': '检查',
 'settings.backupRestore': '恢复',
 'settings.backupConfirm': '确认用这份快照覆盖当前的记忆与任务数据？写盘前会自动再存一份 pre-restore 备份。',
 'settings.backupDryRun': '恢复预检',
 'settings.backupWrite': '将写入',
 'settings.backupDelete': '将删除',
 'settings.backupRestored': '已恢复文件',
 'settings.backupDone': '备份完成',
 'settings.backupWorking': '正在备份…',
 'settings.backupEmpty': '还没有备份',
 'settings.backupNodes': '节点',
 'settings.dedupe': '去重读',
 'settings.dedupeLine': '命中 {hits} 次 · 省下约 {chars} 字符',
      'settings.qualityTaskOnlyHint': '没有活动任务（纯问答）就不跑，省下每轮十几秒；关掉则每轮都跑。',
      'settings.autoContinue': '自动续推对话',
      'settings.autoContinueHint': '一轮结束后按「续推概率」判定：自检没过、待办未清、异常收尾、把疑问抛回给你等证据足够（p≥0.5）才唤醒继续，否则不排空轮次。',
      'settings.autoCloseTask': '做完自动收尾任务',
      'settings.autoCloseTaskHint': '任务还开着、这一轮干净结束且模型明确说「没有待办了」时，自动让它调 pdsh_task_done 把任务关掉（蒸馏+提交），不再把任务永久挂着。同一任务只问一次。',
      'settings.continueScore': '续推判定',
      'settings.continueScoreLine': 'p={p} · {reasons}',
      'settings.continueScoreNone': '还没有判定（这一版跑起来后才有）',
      'settings.continueScoreCalib': '校准：高于阈值实际动手 {above} · 低于阈值 {below}（样本 {n}）',
      'settings.continueScoreNoData': '样本还不够',
      'settings.maxRounds': '单任务续推上限（轮）',
      'settings.projects': '已授权项目',
      'settings.configScope': '配置作用域',
      'settings.configScopeProject': '仅本项目',
      'settings.configScopeGlobal': '全局默认',
      'settings.configScopeProjectHint': '改动只写入当前项目的 .pdsh/config.json',
      'settings.configScopeGlobalHint': '改动写入 ~/.dsh/powerdsh/config.json，所有项目跟随；本项目里单独设置过的键仍以项目为准',
      'settings.projectsCount': '{n} 个',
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
  'card.pdsh_issue': '提问卡',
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
      'dock.computer': '桌面 {n}/{b} 截图 ≈ {t} tok',
      'dock.injectDrift': '前缀漂移',
      'dock.injectStable': '前缀稳定',
      'dock.injectDriftTitle': '记忆段字节与上一轮不同：上游缓存会从这里断开',
      'dock.injectStableTitle': '记忆段与上一轮逐字节相同：稳定前缀能命中缓存',
    }
    var en = {
      'tab.title': 'PowerDSH',
      'panel.board': 'Board',
      'panel.meetings': 'Meetings',
      'panel.tickets': 'Tickets',
      'meeting.title': 'Meeting room',
      'meeting.total': '{n} meetings',
      'meeting.counts': '{s} speeches · {d} decisions · {a} actions',
      'meeting.refresh': 'Refresh',
      'meeting.empty': 'No meetings yet. Let the agent open one: pdsh_meeting {action:"open", topic:"…"}',
      'meeting.error': 'Could not read',
      'meeting.open': 'In progress',
      'meeting.closed': 'Closed',
      'meeting.topic': 'Topic',
      'meeting.agenda': 'Agenda',
      'meeting.roles': 'Participants',
      'meeting.speeches': 'Speeches',
      'meeting.decisions': 'Decisions',
      'meeting.actions': 'Action items',
      'meeting.summary': 'Outcome',
      'meeting.subagent': 'subagent',
      'meeting.selfplay': 'played by the lead',
      'meeting.nospeech': '(no speeches yet)',
      'meeting.nodecision': '(not converged)',
      'meeting.noaction': '(none)',
      'ticket.title': 'Tickets',
      'ticket.total': '{n} tickets',
      'ticket.refresh': 'Refresh',
      'ticket.empty': 'No tickets yet. Dispatch meeting action items into tickets: pdsh_ticket {action:"dispatch"}',
      'ticket.error': 'Could not read',
      'ticket.columnEmpty': '(empty)',
      'ticket.owner': 'Owner',
      'ticket.id': 'ID',
      'ticket.status': 'Status',
      'ticket.priority': 'Priority',
      'ticket.source': 'Source meeting',
      'ticket.createdAt': 'Created',
      'ticket.updatedAt': 'Updated',
      'ticket.notes': 'Notes',
      'ticket.noNotes': '(no notes yet)',
      'ticket.status.open': 'Not started',
      'ticket.status.doing': 'In progress',
      'ticket.status.review': 'In review',
      'ticket.status.done': 'Done',
      'ticket.status.blocked': 'Blocked',
      'toggle.on': 'PowerDSH on',
      'toggle.off': 'PowerDSH off',
      'toggle.hint': 'Toggle memory retrieval and turn snapshots for this project',
      'recall.do': 'Recall',
      'recall.done': 'Recalled',
      'recall.hint': 'Remove this message from the model context (the session log is kept)',
      'recall.undo': 'Restore this message',
      'pause.title': 'Stop',
      'pause.hint': 'Abort the current generation (same as Esc Esc)',
      'pause.busy': 'No generation running right now',
      'style.card': 'Card',
      'style.code': 'Raw',
      'style.hint': 'Toggle between the visual card and the raw code block',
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
      'board.scopeProject': 'Project memory',
      'board.scopeGlobal': 'Global memory',
      'board.scopeGlobalHint': 'Cross-project experience stored in ~/.dsh/powerdsh/nodes',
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
      'board.shown': 'Shown {n}',
      'board.shownCap': 'Shown {n} (cap reached; more exist)',
      'board.project': 'Project',
      'board.noProject': 'No project yet. Pick a root in Settings → PowerDSH.',
      'board.detail': 'Node detail',
      'board.back': 'Back to list',
      'board.health': 'Index health',
      'board.healthOk': 'consistent',
      'board.healthBad': 'inconsistent',
      'board.list': 'List',
      'board.graph': 'Graph',
      'board.zoomIn': 'Zoom in',
      'board.zoomOut': 'Zoom out',
      'board.zoomReset': 'Reset',
      'board.graphHint': 'Links = same task or shared tag; wheel to zoom, drag to pan, click a node to read it.',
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
      'settings.groupGuard': 'System load guard (anti-freeze / anti-lag)',
      'settings.guard': 'Enable system load guard',
      'settings.guardHint': 'When free memory runs low, pause auto-continue, cap concurrent commands and desktop actions, and remind the model to do one thing at a time; falls back to combined metrics when memory is unavailable.',
      'settings.guardNow': 'Current load',
      'settings.guardLoad': 'Load-per-core threshold',
      'settings.guardMem': 'Free memory below',
      'settings.guardMaxExec': 'Concurrent commands per workspace',
      'settings.guardMaxExecGlobal': 'Global concurrent command cap',
      'settings.guardMaxDesktop': 'Concurrent desktop actions per workspace',
      'settings.guardHint2': 'Free memory drives the verdict: only low memory counts as busy, and load/IO merely add weight when memory is also tight (slow disks are normal and should not throttle). Concurrency is per workspace with a global cap, so one workspace long command no longer starves the others.',
      'settings.groupRepeat': 'Repetition breaker (anti self-spinning)',
      'settings.repeat': 'Enable the output / thinking repetition breaker',
      'settings.repeatHint': 'When the model repeats the same text inside one generation, abort that turn during streaming and queue one recovery turn that forbids restating and asks for a conclusion; the aborted turn is not distilled and gets no extra continuation. The thinking threshold is wider than the output one so legitimate re-quoting is not killed. The recovery budget is configurable and resets once the model produces normal output again.',
      'settings.repeatNow': 'Current state',
      'settings.repeatOutput': 'Consecutive output repeats counted as spinning',
      'settings.repeatThinking': 'Consecutive thinking repeats counted as spinning',
      'settings.repeatRecoveryMax': 'Max recovery rounds after a break (0 = none)',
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
      'settings.computer': 'Desktop token saver',
      'settings.computerHint': 'When the computer-use plugin is installed, inject the text-first rule; the full section only appears while desktop work is recent.',
      'settings.computerBudget': 'Screenshot budget',
      'settings.computerBudgetHint': 'Shots allowed for one desktop run; over budget it asks first.',
      'settings.section.overview': 'Overview',
      'settings.section.desktop': 'Desktop update',
      'settings.groupProject': 'Project and tasks',
      'settings.groupMemory': 'Memory and injection',
      'settings.groupAutoConsolidate': 'Auto-consolidate memory (small points → big points)',
      'settings.autoConsolidate': 'Auto-consolidate related small points',
      'settings.autoConsolidateHint': 'After saving memory, re-distil related small points into one big point: search returns the big point, cutting injection and retrieval tokens. Old points stay traceable as superseded. Core memory mechanism, not an extra.',
      'settings.autoConsolidateMinGroup': 'Minimum small points to merge',
      'settings.autoConsolidateMinGroupHint': 'Skip topics with fewer related small points than this. Default 3.',
      'settings.autoConsolidateThreshold': 'Topic relatedness threshold',
      'settings.autoConsolidateThresholdHint': 'Relatedness scored over title/summary/tags; higher is stricter. Default 0.15.',
      'settings.autoConsolidateMaxGroups': 'Max groups per run',
      'settings.autoConsolidateMaxGroupsHint': 'Caps how many groups one auto-consolidation pass merges. Default 4.',
      'settings.autoConsolidateModel': 'Re-distil with a model (costs tokens)',
      'settings.autoConsolidateModelHint': 'When on, one semantic rewrite pass running a line-by-line source check; failures fall back to mechanical merge. Default off = zero model calls.',
      'settings.autoConsolidateNow': 'Merge now',
      'settings.autoConsolidateDone': 'Merged {groups} groups into big points, removing {nodes} small points',
      'settings.autoConsolidateNone': 'No related small points to merge',
      'settings.groupRules': 'Rules, workflows and global memory',
      'settings.groupSound': 'Notification sound',
      'settings.soundEnabled': 'Chime when your attention is needed',
      'settings.soundEnabledHint': 'Plays on turn completion, decision/consent cards, task finish, and errors. Pick events below.',
      'settings.soundPreset': 'Built-in sound',
      'settings.soundPresetChime': 'Chime',
      'settings.soundPresetBell': 'Bell',
      'settings.soundPresetClick': 'Click',
      'settings.soundPresetPop': 'Pop',
      'settings.soundPresetCustom': 'Custom audio',
      'settings.soundPresetNone': 'Silent',
      'settings.soundVolume': 'Volume (0–1)',
      'settings.soundVolumeHint': '0 = mute, 1 = loudest. Applies to built-in and custom audio.',
      'settings.soundEvents': 'When to chime',
      'settings.soundEventsHint': 'Pick which events should play a sound; all on by default.',
      'settings.soundEvent.turnComplete': 'A turn finished replying',
      'settings.soundEvent.issue': 'A decision card awaits your call',
      'settings.soundEvent.decision': 'Round budget decision card',
      'settings.soundEvent.consent': 'A continuation awaits confirmation',
      'settings.soundEvent.taskDone': 'Task finished',
      'settings.soundEvent.error': 'Error / repetition breaker',
      'settings.soundUpload': 'Custom audio',
      'settings.soundUploadHint': 'Upload an audio file (≤2MB), pick "Custom audio" to use it; stored in this browser.',
      'settings.soundUploaded': 'Uploaded',
      'settings.soundUploadedHint': 'Custom audio is set.',
      'settings.soundTooLarge': 'Audio file must be under 2MB',
      'settings.soundClear': 'Clear',
      'settings.soundTest': 'Preview',
      'settings.soundTestGo': 'Play a preview',
      'settings.soundNoCustom': 'No custom audio uploaded yet',
      'settings.groupSearch': 'Web search (pdsh_search)',
      'settings.searchEnabled': 'Enable external search',
      'settings.searchEnabledHint': 'Off makes pdsh_search refuse immediately; global switch.',
      'settings.searchWebEngine': 'Web search engine',
      'settings.searchWebEngineHint': 'auto = keyless 360+Bing fallback; brave = forced Brave API, needs a Brave key first.',
      'settings.searchAcademicProvider': 'Academic provider',
      'settings.searchAcademicProviderHint': 'crossref keyless by default; openalex bills in USD since 2026; arxiv keyless; semanticscholar throttles without a key.',
      'settings.searchGithubType': 'GitHub default type',
      'settings.searchLimit': 'Default result limit',
      'settings.searchTimeoutMs': 'Request timeout (ms)',
      'settings.searchGithubKey': 'GitHub Token',
      'settings.searchBraveKey': 'Brave Search key',
      'settings.searchSemanticScholarKey': 'Semantic Scholar key',
      'settings.searchOpenAlexKey': 'OpenAlex key',
      'settings.searchKeyHint': 'Keys live in ~/.dsh/powerdsh/search.json (not in git, not in backups). Leave blank and save to clear; env vars take priority. Masked display only, never echoes plaintext.',
      'settings.groupCoding': 'Coding and desktop',
      'settings.groupPrompt': 'Custom instructions (Kilo Code style)',
      'settings.groupModel': 'Model parameters and thinking',
      'settings.groupRetry': 'Request retry',
      'settings.groupBackup': 'Backup and restore',
      'settings.groupExtras': 'Extras',
      'settings.extrasQuote': '"That would cost a good deal of money, sir."',
      'settings.extrasQuoteFrom': '— The Million Pound Note (1954)',
      'settings.craftXqc': 'Inject xQc (xqcstack) craft prompts',
      'settings.craftXqcHint': 'xQc group: injects only the 8 skill index entries; on = index + a pdsh_file read-the-full-text directive, off = nothing.',
      'settings.craftPoteto': 'Inject poteto (pstack) prompts',
      'settings.craftPotetoHint': 'poteto group: injects only the 60 skill index entries; on = index + a pdsh_file read-the-full-text directive, off = nothing.',
      'settings.craftBudget': 'Craft prompt budget (tokens)',
      'settings.craftBudgetHint': 'Token cap for the index fragments; skills beyond it stay in prompts/ (read via pdsh_file).',
      'settings.roamEnabled': 'Web roam (auto-collect and distill into global memory)',
      'settings.roamEnabledHint': 'A resident loop that picks its own topics (seeds derived from memory tags/titles, with fallback tech words on a cold start) → search → fetch page text → mechanically extract memory nodes. No model cost. Off by default; once on it runs itself, no query set needed.',
      'settings.roamSeeds': 'Extra seeds (optional)',
      'settings.roamSeedsPlaceholder': 'Leave empty; one extra topic per line if you want',
      'settings.roamSeedsSave': 'Save seeds',
      'settings.roamSeedsHint': 'Empty = rely entirely on memory-derived seeds + fallback tech words; anything here joins the seed pool.',
      'settings.roamSeedsPerRound': 'Seeds per round',
      'settings.roamSeedsPerRoundHint': 'Max seeds searched per round (default 3); searched seeds rotate out next round.',
      'settings.roamInterval': 'Roam interval (minutes)',
      'settings.roamIntervalHint': 'Minimum gap between two rounds; at least 1 minute.',
      'settings.roamRequestsPerDay': 'Daily request budget',
      'settings.roamRequestsPerDayHint': 'Max search/fetch requests per day; stops at the line.',
      'settings.roamBytesPerDay': 'Daily byte budget',
      'settings.roamBytesPerDayHint': 'Max page bytes fetched per day; stops at the line.',
      'settings.roamFetchDepth': 'Pages fetched per round',
      'settings.roamFetchDepthHint': 'How many top hits get their page text fetched per round (the most expensive step).',
      'settings.roamDeepEnabled': 'Deep dive (hand to an Agent)',
      'settings.roamDeepEnabledHint': 'Queues a few qualifying hits for one Agent deep-read turn — the only part that costs model money, with its own daily count cap. Off by default.',
      'settings.roamDeepBudget': 'Daily deep dives',
      'settings.roamDeepBudgetHint': 'Max deep-dive tasks dispatched per day (independent of the search/fetch budget).',
      'settings.roamStatus': 'Roam status',
      'settings.roamStatusHint': 'Today’s budget left, nodes written, deep dives used, and how many are queued. Output and ledger live in global memory (~/.dsh/powerdsh), never inside a workspace.',
      'settings.roamGate': 'Junk gate',
      'settings.roamGateHint': 'Hits below the score/length bar are only marked seen, never written (quality over quantity); written nodes go to global memory — searchable, but excluded from the injected digest.',
      'settings.roamMinScoreShort': 'Score ≥',
      'settings.roamMinBodyShort': 'Text ≥ chars',
      'settings.roamRunNow': 'Roam one round now',
      'settings.roamDeepNow': 'Dispatch deep dives',
      'settings.roamRan': 'One round done (see status above)',
      'settings.roamSkipped': 'Skipped',
      'settings.roamDeepSent': 'Deep dives dispatched: ',
      'settings.roamDeepFailed': 'Deep dive dispatch failed',
      'settings.saveRejected': 'Some settings were rejected by the host (stale plugin version — restart the host)',
      'settings.groupRoam': 'Web roam',
      'settings.roamPace': 'Pace',
      'settings.roamIntervalShort': 'Every (min)',
      'settings.roamSeedsPerRoundShort': 'Seeds/round',
      'settings.roamFetchDepthShort': 'Fetch',
      'settings.roamPaceHint': 'Seeds searched per round and top hits fetched for page text (fetching costs bandwidth).',
      'settings.roamBudget': 'Daily budget',
      'settings.roamRequestsShort': 'Requests',
      'settings.roamBytesShort': 'Bytes',
      'settings.roamBudgetHint': 'Max requests and MB of page text per day; stops at the line.',
      'settings.roamDeep': 'Deep dive',
      'settings.roamDeepBudgetShort': 'Daily cap',
      'settings.roamDeepCompactHint': 'Hands a few qualifying hits to an Agent for one deep-read turn (new session). Only this step spends model money.',
      'settings.groupAuto': 'Auto regression & budget',
      'settings.groupMeetingEnforce': 'Enforce meeting room',
      'settings.meetingEnforce': 'Enforce meeting room & tickets',
      'settings.meetingEnforceOn': 'On: meetings before planning, tickets for actions',
      'settings.meetingEnforceOff': 'Off',
      'settings.meetingEnforceHint': 'When on, a hard process section is injected: planning and trade-offs must open a meeting first (pdsh_multimind / pdsh_meeting), action items must be dispatched as tickets (pdsh_ticket) and walked to done; open meetings and unfinished tickets block wrap-up. Trivial one-line fixes may skip the meeting.',
      'settings.autoRegEnabled': 'Auto regression (human in the loop)',
      'settings.autoRegEnabledHint': 'You set the goal and satisfaction criteria; the model runs the check → revises → re-runs without per-round confirmation. Stops with a decision card on a deadlock; never rolls back or deletes data. Off by default.',
      'settings.autoRegCommand': 'Satisfaction criteria command',
      'settings.autoRegCommandHint': 'e.g. `npm test`; run each round, exit code 0 counts as green.',
      'settings.autoRegMaxRounds': 'Max rounds',
      'settings.autoRegConsecutiveGreen': 'Consecutive green rounds',
      'settings.autoRegNoProgressRounds': 'No-progress threshold',
      'settings.autoRegNumbersHint': 'Converges after this many consecutive green rounds with no open fixes; stops with a decision card after this many rounds with no progress or past the max rounds.',
      'settings.autoBudgetLimits': 'Hard budget gate',
      'settings.autoBudgetTokens': 'Turn token cap',
      'settings.autoBudgetCalls': 'Model call cap',
      'settings.autoBudgetCallsShort': 'calls',
      'settings.autoBudgetYuan': 'Estimated cost cap (CNY)',
      'settings.autoBudgetYuanShort': 'CNY',
      'settings.autoBudgetHint': 'Stops with a decision card when any of tokens / model calls / estimated cost hits its line; 0 = unlimited for that line (all off by default).',
      'settings.autoDigestEnabled': 'Scheduled digest',
      'settings.autoDigestEnabledHint': 'Runs on a resident host loop to summarize project state, cost, tickets and memory into one page. Off by default.',
      'settings.autoDigestInterval': 'Digest interval (min)',
      'settings.autoDigestHint': 'Minimum interval between scheduled digests, stored in ms; minimum 1 minute.',
      'settings.autoRunbookEnabled': 'Failure → runbook capture',
      'settings.autoRunbookEnabledHint': 'When the same failure signature repeats up to the threshold, capture a verified troubleshooting entry for the next occurrence. Off by default.',
      'settings.autoStatus': 'Read-only status summary',
      'settings.autoStatusHint': 'Regression (status/round/green), budget (this turn used/left), and last digest time; - when absent.',
      'settings.autoRegSummary': 'Regression',
      'settings.autoRegStatus': 'status',
      'settings.autoRegRound': 'round',
      'settings.autoRegGreen': 'green',
      'settings.autoBudgetSummary': 'Budget',
      'settings.autoBudgetUsed': 'tokens',
      'settings.autoBudgetCalls': 'Model call cap',
      'settings.autoBudgetYuan': 'Estimated cost cap (CNY)',
      'settings.autoDigestLast': 'Last digest',
      'settings.autoRemain': 'left',
      'settings.roamSeedsPlaceholder': 'Leave empty — topics come from memory automatically',
      'settings.groupEnhance': 'Capability boost',
      'settings.uiStudioEnabled': 'LLM UI build & verification',
      'settings.uiStudioEnabledHint': 'Describe the interface as a structured JSON spec, render it with deterministic code to HTML / QML / Flutter / Tkinter, then verify with structural rules and DOM/a11y checks. No screenshots by default. Call via pdsh_ui_studio.',
      'settings.uiStudioDom': 'Live DOM / a11y verification (CDP, no screenshots)',
      'settings.uiStudioDomHint': 'Off by default = offline static verification only (zero external deps, zero pixels). Turn on to evaluate DOM/a11y in an already-open local browser over CDP; still no screenshots.',
      'settings.uiStudioAesthetic': 'Aesthetic boost (18 open-source UI design skills)',
      'settings.uiStudioRuntime': 'Runtime verification (real toolchains)',
      'settings.uiStudioRuntimeHint': 'Off by default = zero external processes. When on, build runs the source through the real toolchain: QML→qmllint + headless PyQt6 load, Tkinter→py_compile, Flutter→dart analyze. Missing tools report unavailable, never a fake pass. Still no screenshots.',
      'settings.uiStudioAestheticHint': 'Blends 18 open-source UI design skills (frontend-design / web-design-guidelines / impeccable / taste-skill / apple-design / design-system, etc.): injects design guidance and flags AI template looks and Web Interface Guidelines anti-patterns. Warns, never blocks; a direction the user named wins.',
      'settings.groupDesktop': 'Desktop update',
      'settings.rulesTokens': 'Rules budget (tokens)',
      'settings.rulesTokensHint': 'Injection cap for the merged .pdsh/rules/*.md and mode rules; overflow is cut by line.',
      'settings.workflows': 'Workflow index',
      'settings.workflowsHint': 'Injects the names and one-line descriptions of .pdsh/workflows/*.md; bodies are fetched on demand.',
      'settings.globalMemory': 'Global memory',
      'settings.globalMemoryHint': 'Injects cross-project experience from ~/.dsh/powerdsh/nodes with its own budget.',
      'settings.globalMemoryTokens': 'Global memory budget (tokens)',
      'settings.updateGuard': 'Block DSH updates',
      'settings.updateGuardHint': 'The desktop shell only checks for updates while resources/app-update.yml exists; blocking renames that file and can be undone.',
      'settings.updateBlocked': 'Now: blocked',
      'settings.updateOpen': 'Now: enabled',
      'settings.updateNotFound': 'No desktop install found',
      'settings.customPrompt': 'Custom instructions (Kilo Code style)',
      'settings.customPromptHint': 'Injected as user instructions (project .pdsh/prompt.md; global ~/.dsh/powerdsh/prompt.md). Empty = nothing injected.',
      'settings.customPromptSave': 'Save to project',
      'settings.customPromptSaved': 'Saved ({n} chars)',
      'settings.modelParams': 'Model parameters (empty/0 = no override)',
      'settings.temperature': 'temperature',
      'settings.topP': 'topP',
      'settings.maxTokens': 'maxTokens',
      'settings.effort': 'reasoning effort',
      'settings.modelParamsHint': 'Sent with the chat request; same-named fields in a mode file win.',
      'settings.mode': 'Current mode',
      'settings.modeHint': 'Role + tool allowlist from .pdsh/modes/<name>.md. Available: {list}',
      'settings.promptNone': '(none)',
      'settings.thinking': 'Lean thinking',
      'settings.thinkingHint': 'Stop once you have the answer, no re-arguing, no spinning; safety checks stay.',
      'settings.scope': 'Scope declaration',
      'settings.scopeHint': 'Declares authorized local engineering work to cut boilerplate refusals; real limits stay.',
      'settings.costSaved': 'Saved today (counterfactual)',
 'settings.costRecent': 'Recent turns',
 'settings.costRecentLine': 'avg in {in} / out {out} · cache hit {hit} · costliest turn out {top}',
 'settings.costRecentNone': 'No per-turn samples yet (available after this version runs)',
 'settings.retryTitle': 'Model request auto-retry (global, ~/.dsh/powerdsh/retry.json)',
 'settings.retryEnabled': 'Retry dropped connections',
 'settings.retryEnabledHint': 'Only takes over disconnect-class failures: the built-in retry runs first, and this escalates only once that chain gives up on something that is not a dead end.',
 'settings.retryAttempts': 'Max retries',
 'settings.retryAttemptsHint': '0 = keep trying until success (bounded by the incident budget below); dead ends (bad key, expired subscription, no balance, 401/403) are never retried.',
 'settings.retryInitial': 'First backoff (ms)',
 'settings.retryDelayHint': 'Exponential with jitter, capped by the next row; a provider Retry-After wins over the window.',
 'settings.retryMax': 'Max backoff (ms)',
 'settings.retryBudget': 'Incident budget (minutes)',
 'settings.retryBudgetHint': 'Caps infinite mode so one dead endpoint is not hammered forever; 0 = no cap.',
 'settings.retryStats': 'This process',
 'settings.retryTakeovers': 'takeovers',
 'settings.retryDeadEnds': 'dead ends',
 'settings.retryExhausted': 'budget spent',
 'settings.backupTitle': 'Backup & restore (memory + tasks)',
 'settings.backupNow': 'Back up now',
 'settings.backupExport': 'Export',
 'settings.backupExportWithPlugins': 'Export (+ plugin code)',
 'settings.backupPlugins': 'Plugins to back up',
 'settings.backupDir': 'Backup folder',
 'settings.backupDirHint': 'Project-relative or absolute (e.g. D:/backups/pdsh); defaults to .pdsh/backups — kept out of git and never packed into its own snapshot.',
 'settings.backupPluginsHint': 'Only checked plugins are packed into the tar.gz; the rest stay in the inventory (restore still lists them by version).',
 'settings.backupPickPlugin': 'Pick at least one plugin before exporting code',
 'settings.backupPickAll': 'Select all',
 'settings.backupPrune': 'Clean legacy leftovers',
 'settings.backupPruneScan': 'Scan',
 'settings.backupPruneApply': 'Delete',
 'settings.backupPruneConfirm': 'Delete the old split plugin archives and unreadable files? The new single-pack format does not need them.',
 'settings.backupPruneHint': 'Old pdsh-plugins-*.tar.gz sidecars and broken files only take space; scan first, then decide.',
 'settings.backupPruneDone': 'Files deleted',
 'settings.restartNeeded': 'The host is still running older code (unknown route) — restart DSH and retry',
 'settings.backupPickNone': 'Clear all',
 'settings.backupPluginCount': 'with plugins',
 'settings.backupPluginsShort': 'plugins',
 'settings.backupHint': 'Packs memory and task data under .pdsh into a gzip snapshot in .pdsh/backups/ (never committed); the DSH plugin inventory is recorded too.',
 'settings.backupCheck': 'Check',
 'settings.backupRestore': 'Restore',
 'settings.backupConfirm': 'Overwrite the current memory and task data with this snapshot? A pre-restore backup is written first.',
 'settings.backupDryRun': 'Restore dry run',
 'settings.backupWrite': 'would write',
 'settings.backupDelete': 'would delete',
 'settings.backupRestored': 'Files restored',
 'settings.backupDone': 'Backup written',
 'settings.backupWorking': 'Backing up…',
 'settings.backupEmpty': 'No backups yet',
 'settings.backupNodes': 'nodes',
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
      'settings.autoCloseTask': 'Auto-close a finished task',
      'settings.autoCloseTaskHint': 'When a task is still open and a clean turn explicitly declares nothing left to do, have the model call pdsh_task_done (distill + commit) instead of leaving the task dangling forever. Asked once per task.',
      'settings.maxRounds': 'Auto-continue rounds per task',
      'settings.projects': 'Authorized projects',
      'settings.projectsCount': '{n} projects',
      'settings.configScope': 'Config scope',
      'settings.configScopeProject': 'This project',
      'settings.configScopeGlobal': 'Global default',
      'settings.configScopeProjectHint': "Changes write this project's .pdsh/config.json only",
      'settings.configScopeGlobalHint': "Changes write ~/.dsh/powerdsh/config.json and every project follows; keys this project set explicitly still win",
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
  'card.pdsh_issue': 'Question card',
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
      'dock.computer': 'desktop {n}/{b} shots ≈ {t} tok',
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
    // 面板里同时挂着设置页、底栏和续推投递器，三处都在轮询 state。相同请求在
    // 飞行中就复用同一个 promise：既省掉重复的状态计算（每次要跑 6 个 git 子进程
    // 加若干文件读），也省掉 renderer 的 JSON 解析与重渲染——这是"开着面板就卡"
    // 的主要来源之一。写操作（apiPost）不合并，避免错过确认/投递的时序。
    var inflightGets = Object.create(null)
    function apiGet(action, params) {
      var qs = new URLSearchParams({ action: action })
      Object.keys(params || {}).forEach(function (key) {
        if (params[key] !== undefined && params[key] !== null) qs.set(key, String(params[key]))
      })
      var url = '/pdsh/api?' + qs.toString()
      if (inflightGets[url]) return inflightGets[url]
      var pending = fetch(url, { headers: { accept: 'application/json' } }).then(function (res) {
        return res.json()
      })
      inflightGets[url] = pending
      var clear = function () {
        if (inflightGets[url] === pending) delete inflightGets[url]
      }
      pending.then(clear, clear)
      return pending
    }
    // 页面不可见时轮询没有意义：后台 tab 里每 2 秒跑一次完整 state 是纯浪费。
    function pollInterval(visibleMs, hiddenMs) {
      if (typeof document === 'undefined' || !document.visibilityState || document.visibilityState === 'visible') return visibleMs
      return hiddenMs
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

    // --------------------------------------------------------- recall button
    // 每条消息气泡下方的「撤回」按钮：
    //   - assistant 气泡用 conversation.chat.assistant-actions slot（官方扩展点）。
    //   - user 气泡没有 slot，靠 MutationObserver 给每条 [data-chat-flow-kind='user']
    //     末尾挂一个 DOM 按钮（拿到消息 id 就够了）。
    // 状态存在全局 recall.json（与 pdsh_recall 同一份），点一下就调用 /pdsh/api?action=recall.mutate。
    var recalledBySession = Object.create(null)   // sessionId → Set<messageId>
    var activeSessionId = null

    function setRecalled(sessionId, ids) {
      if (!sessionId) return
      var set = new Set()
      ;(Array.isArray(ids) ? ids : []).forEach(function (id) { set.add(String(id)) })
      recalledBySession[sessionId] = set
    }

    function isRecalled(messageId) {
      if (!activeSessionId || !messageId) return false
      var set = recalledBySession[activeSessionId]
      return !!(set && set.has(String(messageId)))
    }

    function mutateRecall(sessionId, messageId, action) {
      if (!sessionId || !messageId) return Promise.resolve(null)
      var set = recalledBySession[sessionId] || (recalledBySession[sessionId] = new Set())
      if (action === 'recall') set.add(String(messageId))
      else set.delete(String(messageId))
      return apiPost('recall.mutate', { session: sessionId, action: action, ids: [messageId] })
        .then(function (res) {
          if (res && res.recalled) setRecalled(sessionId, res.recalled)
          return res
        })
        .catch(function () {
          return apiGet('recall.list', { session: sessionId }).then(function (state) {
            if (state && state.recalled) setRecalled(sessionId, state.recalled)
          }).catch(function () {})
        })
    }

    function AssistantRecallButton(props) {
      var sessionId = props && props.sessionId
      var messageId = props && props.messageId
      if (!sessionId || !messageId) return null
      var initial = props && typeof props.isRecalled === 'boolean' ? props.isRecalled : isRecalled(messageId)
      var recalledState = React.useState(initial)
      var recalled = recalledState[0]
      var setRecalledState = recalledState[1]
      var pendingState = React.useState(false)
      var pending = pendingState[0]
      var setPending = pendingState[1]
      React.useEffect(function () {
        activeSessionId = sessionId
        setRecalledState(isRecalled(messageId))
      }, [sessionId, messageId])
      var onClick = React.useCallback(function () {
        if (pending) return
        setPending(true)
        var nextAction = recalled ? 'restore' : 'recall'
        mutateRecall(sessionId, messageId, nextAction).then(function () {
          setRecalledState(nextAction === 'recall')
          setPending(false)
        })
      }, [pending, recalled, sessionId, messageId])
      var label = recalled ? t('recall.done') : t('recall.do')
      var title = recalled ? t('recall.undo') : t('recall.hint')
      return h(
        'button',
        {
          type: 'button',
          onClick: onClick,
          disabled: pending,
          title: title,
          'aria-label': title,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            height: 22,
            padding: '0 8px',
            marginLeft: 6,
            borderRadius: 5,
            border: 'none',
            background: recalled ? 'var(--dsw-alias-label-tertiary, #5c6570)' : 'transparent',
            color: recalled ? '#ffffff' : 'var(--dsw-alias-label-tertiary, #5c6570)',
            cursor: pending ? 'default' : 'pointer',
            fontSize: 11,
            lineHeight: 1,
            opacity: pending ? 0.5 : 1,
            transition: 'background 120ms ease',
          },
        },
        label,
      )
    }

    function installUserRecallObserver() {
      if (typeof MutationObserver !== 'function') return function () {}
      function parseFlowKey(key) {
        if (!key || typeof key !== 'string') return null
        var m = /^(\d+):(.*)$/.exec(key)
        if (!m) return null
        var kindLen = parseInt(m[1], 10)
        var kind = m[2].slice(0, kindLen)
        var id = m[2].slice(kindLen)
        return { kind: kind, id: id }
      }
      function applyRecalledStyle(btn, recalled) {
        btn.dataset.pdshRecalled = recalled ? '1' : '0'
        btn.textContent = recalled ? t('recall.done') : t('recall.do')
        btn.title = recalled ? t('recall.undo') : t('recall.hint')
        if (recalled) {
          btn.style.background = 'var(--dsw-alias-label-tertiary, #5c6570)'
          btn.style.color = '#ffffff'
          btn.style.opacity = '1'
        } else {
          btn.style.background = 'transparent'
          btn.style.color = 'var(--dsw-alias-label-tertiary, #5c6570)'
          btn.style.opacity = '0.65'
        }
      }
      function addButton(node) {
        if (!(node instanceof Element)) return
        if (node.querySelector('.pdsh-recall-user-btn')) return
        var kind = node.getAttribute('data-chat-flow-kind')
        if (kind !== 'user' && kind !== 'steering') return
        var key = node.getAttribute('data-chat-flow-key')
        var parsed = parseFlowKey(key)
        if (!parsed || !parsed.id) return
        var btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'pdsh-recall-user-btn'
        btn.dataset.pdshMessageId = parsed.id
        Object.assign(btn.style, {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'flex-end',
          height: 22,
          padding: '0 8px',
          margin: '2px 0 0 0',
          borderRadius: 5,
          border: 'none',
          background: 'transparent',
          color: 'var(--dsw-alias-label-tertiary, #5c6570)',
          cursor: 'pointer',
          fontSize: 11,
          lineHeight: 1,
          alignSelf: 'flex-end',
          opacity: '0.65',
          transition: 'opacity 120ms ease, background 120ms ease',
        })
        btn.addEventListener('click', function () {
          if (!activeSessionId) return
          var id = btn.dataset.pdshMessageId
          var currently = btn.dataset.pdshRecalled === '1'
          var nextAction = currently ? 'restore' : 'recall'
          mutateRecall(activeSessionId, id, nextAction).then(function () {
            applyRecalledStyle(btn, nextAction === 'recall')
          })
        })
        var anchor = node.querySelector('.userRow') || node
        anchor.appendChild(btn)
        applyRecalledStyle(btn, isRecalled(parsed.id))
      }
      function scan(root) {
        if (!(root instanceof Element) && root !== document) return
        var list = (root.querySelectorAll || document.querySelectorAll).call(root, '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]')
        for (var i = 0; i < list.length; i += 1) addButton(list[i])
      }
      scan(document)
      var observer = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i += 1) {
          var mutation = mutations[i]
          for (var j = 0; j < mutation.addedNodes.length; j += 1) scan(mutation.addedNodes[j])
        }
      })
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true })
      var poll = setInterval(function () {
        if (!activeSessionId) return
        apiGet('recall.list', { session: activeSessionId }).then(function (state) {
          if (!state || !state.recalled) return
          setRecalled(state.session, state.recalled)
          var rows = document.querySelectorAll('.pdsh-recall-user-btn')
          rows.forEach(function (b) { applyRecalledStyle(b, isRecalled(b.dataset.pdshMessageId)) })
        }).catch(function () {})
      }, 15000)
      return function () {
        clearInterval(poll)
        try { observer.disconnect() } catch (e) {}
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
          minWidth: 0,
          boxSizing: 'border-box',
          outline: 'none',
        },
      })
    }

    /**
     * 数字输入：本地草稿，失焦/回车才提交。
     *
     * 之前每个按键都 saveConfig + 整页 load，输入 "100" 会依次写 1、10、100，
     * 中途的 `load()` 还会把受控值刷回旧值——用户看到的就是「设置自己变回去了」。
     * 输入框里正在敲的字不该同时是写盘动作。
     */
    function numberInput(value, onCommit, options) {
      return h(NumberInput, { value: value, onCommit: onCommit, options: options || {} })
    }

    function NumberInput(props) {
      var opts = props.options || {}
      var initial = props.value === null || props.value === undefined ? '' : String(props.value)
      var textState = React.useState(initial)
      var text = textState[0]
      var setText = textState[1]
      var focused = React.useRef(false)
      // 外部值变了（保存后重新 load）且不在输入中，才同步草稿。
      React.useEffect(function () {
        if (focused.current) return
        setText(props.value === null || props.value === undefined ? '' : String(props.value))
      }, [props.value])
      var commit = function () {
        focused.current = false
        var next = text
        if (next !== initial) props.onCommit(next)
      }
      return h('input', {
        value: text,
        inputMode: 'numeric',
        placeholder: opts.placeholder,
        onFocus: function () {
          focused.current = true
        },
        onChange: function (event) {
          setText(event.target.value)
        },
        onBlur: commit,
        onKeyDown: function (event) {
          if (event.key === 'Enter') {
            event.preventDefault()
            event.currentTarget.blur()
          }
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
          minWidth: 0,
          boxSizing: 'border-box',
          outline: 'none',
        },
      })
    }

    function select(value, options, onChange, width) {
      return h(
        'select',
        {
          value: value,
          onChange: function (event) { onChange(event.target.value) },
          style: {
            height: 28, padding: '0 8px', borderRadius: 7, border: '1px solid ' + C.line,
            background: C.bg, color: C.text, fontSize: 12, width: width || 140,
            boxSizing: 'border-box', outline: 'none', cursor: 'pointer',
          },
        },
        options.map(function (opt) {
          return h('option', { key: opt.value, value: opt.value }, opt.label)
        }),
      )
    }

    function textarea(value, onChange, options) {
      var opts = options || {}
      return h('textarea', {
        value: value,
        rows: opts.rows || 5,
        placeholder: opts.placeholder,
        onChange: function (event) {
          onChange(event.target.value)
        },
        style: {
          width: '100%',
          minHeight: 84,
          padding: '7px 9px',
          borderRadius: 7,
          border: '1px solid ' + C.line,
          background: C.bg,
          color: C.text,
          fontSize: 12,
          lineHeight: 1.5,
          resize: 'vertical',
          boxSizing: 'border-box',
          outline: 'none',
          fontFamily: 'inherit',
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
            maxWidth: '100%',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            verticalAlign: 'middle',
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

    /**
     * 可折叠分组。设置页有几十行开关，全铺开等于让人从头找到尾；
     * 分组标题一行、点一下展开，默认只展开第一组。
     */
    function Fold(props) {
      var openState = React.useState(props.defaultOpen === true)
      var open = props.forceOpen === true ? true : openState[0]
      var setOpen = openState[1]
      return h(
        'div',
        { style: { borderTop: props.forceOpen ? 'none' : '1px solid ' + C.line, marginTop: props.forceOpen ? 0 : 10, paddingTop: props.forceOpen ? 0 : 2 } },
        props.forceOpen
          ? h(
              'div',
              { style: { display: 'flex', alignItems: 'baseline', gap: 8, padding: '14px 0 6px' } },
              props.title ? h('span', { style: { fontSize: 12, fontWeight: 600, color: C.sub, flex: 'none' } }, props.title) : null,
              props.summary ? h('span', { style: { fontSize: 11, color: C.sub, minWidth: 0 } }, props.summary) : null,
            )
          : h(
              'button',
              {
                type: 'button',
                'aria-expanded': open ? 'true' : 'false',
                onClick: function () {
                  setOpen(!open)
                },
                style: {
                  width: '100%',
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 8,
                  background: 'transparent',
                  border: 'none',
                  padding: '8px 0',
                  cursor: 'pointer',
                  textAlign: 'left',
                  color: C.text,
                },
              },
              h('span', { style: { fontSize: 12, fontWeight: 600, flex: 'none' } }, (open ? '▾ ' : '▸ ') + props.title),
              props.summary ? h('span', { style: { fontSize: 11, color: C.sub, minWidth: 0 } }, props.summary) : null,
            ),
        open ? h('div', { style: { paddingBottom: props.forceOpen ? 4 : 6 } }, props.children) : null,
      )
    }

    /**
     * 分组标记：只是把扁平的孩子列表切开，本身不渲染。
     * nested=true 表示分组内部的子折叠，在双栏设置页里仍保持可折叠。
     */
    function foldMark(title, summary, defaultOpen, nested) {
      return { __pdshFold: { title: title, summary: summary, defaultOpen: defaultOpen === true, nested: nested === true } }
    }

    /** 小节标记：把孩子列表切成顶部导航的若干小节。 */
    var pdshSectionMarks = []
    function sectionMark(id, title) {
      return { __pdshSection: { id: id, title: title } }
    }
    function __pdshSectionMark(id, title) { return sectionMark(id, title) }

    /** 展平条件分支产生的嵌套数组，过滤空值。 */
    function flattenChildren(children, out) {
      var result = out || []
      for (var i = 0; i < children.length; i += 1) {
        var child = children[i]
        if (child === null || child === undefined || child === false) continue
        if (Array.isArray(child)) flattenChildren(child, result)
        else result.push(child)
      }
      return result
    }

    /** 按小节标记把孩子列表切成 {id, title, items}。 */
    function pdshSectionBlocks(children) {
      var flat = flattenChildren(children)
      var out = []
      var current = { id: 'overview', title: '', items: [] }
      for (var i = 0; i < flat.length; i += 1) {
        var child = flat[i]
        if (child && child.__pdshSection) {
          if (current.items.length) out.push(current)
          current = { id: String(child.__pdshSection.id), title: child.__pdshSection.title, items: [] }
          continue
        }
        if (child && (child.__pdshFold || child.__pdshSection)) continue
        current.items.push(child)
      }
      if (current.items.length) out.push(current)
      return out
    }

    /** 按标记把扁平孩子列表切成若干分组；sectionMode 下外层常显、子折叠仍可点开。 */
    function foldGroups(children, sectionMode) {
      var flat = flattenChildren(children)
      var out = []
      var current = null
      for (var i = 0; i < flat.length; i += 1) {
        var child = flat[i]
        if (child && child.__pdshFold) {
          if (sectionMode && child.__pdshFold.nested) {
            if (!current) {
              current = { meta: { title: '', summary: '', defaultOpen: true }, items: [] }
              out.push(current)
            }
            // 收集紧随其后的控件，直到下一个 foldMark / sectionMark，生成真实子 Fold。
            var subItems = []
            var j = i + 1
            for (; j < flat.length; j += 1) {
              var next = flat[j]
              if (next && (next.__pdshFold || next.__pdshSection)) break
              subItems.push(next)
            }
            current.items.push(h(Fold, {
              key: 'subfold-' + (child.__pdshFold.title || 'sub'),
              title: child.__pdshFold.title,
              summary: child.__pdshFold.summary,
              defaultOpen: child.__pdshFold.defaultOpen,
            }, subItems))
            i = j - 1
            continue
          }
          current = { meta: child.__pdshFold, items: [] }
          out.push(current)
          continue
        }
        if (child && (child.__pdshFold || child.__pdshSection)) continue
        if (!current) {
          current = { meta: { title: '', summary: '', defaultOpen: true }, items: [] }
          out.push(current)
        }
        current.items.push(child)
      }
      return out
        .filter(function (group) {
          return group.items.length
        })
        .map(function (group) {
          return h(
            Fold,
            {
              key: 'fold-' + (group.meta.title || 'misc'),
              title: group.meta.title,
              summary: group.meta.summary,
              defaultOpen: group.meta.defaultOpen,
              forceOpen: sectionMode === true,
            },
            group.items,
          )
        })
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
      inject: ['slots', 'locale', 'theme'],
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
            // 轮询只是兜底：用户点完会走共享通知，立刻刷新。页面隐藏时降到 15 秒。
            var timer = setInterval(load, pollInterval(2000, 15000))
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
        // block is fully replaced). 组件自带小切换按钮：点一下回到原始代码块。
        function PdshFence(props) {
          var model = pdshFenceModel(props && props.code)
          var pct = model.progress == null ? null : model.progress
          var children = props && props.children
          // 默认渲染卡片；用户点切换后就地换成原始代码块（children 是 slot 内层的默认渲染）。
          var modeState = React.useState('card')
          var mode = modeState[0]
          var setMode = modeState[1]
          // 流式生成中别让用户卡着切来切去——等 streaming 结束再给按钮。
          var streaming = !!(props && props.streaming)
          if (mode !== 'card') {
            // children 就是默认代码块渲染（DSH 内置 syntax highlight）。没有就自己渲染纯文本。
            if (children) return h(React.Fragment, null, children)
            return h('pre', {
              style: {
                background: C.layer,
                border: '1px solid ' + C.line,
                borderRadius: 7,
                padding: 10,
                overflowX: 'auto',
                fontSize: 12,
                color: C.text,
              },
            }, h('code', null, props && props.code))
          }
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
                overflow: 'hidden',
              },
            },
            // 右上角小切换
            !streaming && children
              ? h(
                  'button',
                  {
                    type: 'button',
                    title: t('style.hint'),
                    'aria-label': t('style.hint'),
                    onClick: function () { setMode('code') },
                    style: {
                      float: 'right',
                      height: 18,
                      padding: '0 6px',
                      marginLeft: 6,
                      borderRadius: 4,
                      border: '1px solid ' + C.line,
                      background: 'transparent',
                      color: C.sub,
                      cursor: 'pointer',
                      fontSize: 10,
                      lineHeight: 1,
                    },
                  },
                  t('style.code'),
                )
              : null,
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
         // --------------------------------------------------- forced stop button
         // 挂在 composer.input.right slot（输入框右上），用 DSH 内置的 inputActions.stop()
         // 中断当前正在生成的一轮，等同于 Esc Esc。
         function StopButton(props) {
           var inputActions = props && props.inputActions
           var sessionId = props && props.sessionId
           var stopFn = inputActions && typeof inputActions.stop === 'function' ? inputActions.stop : null
           var busyState = React.useState(false)
           var busy = busyState[0]
           var setBusy = busyState[1]
           if (!sessionId || !stopFn) return null
           var onClick = React.useCallback(function () {
             if (busy) return
             setBusy(true)
             try { stopFn() } catch (e) {}
             setTimeout(function () { setBusy(false) }, 600)
           }, [busy, stopFn])
           return h(
             'button',
             {
               type: 'button',
               title: stopFn ? t('pause.hint') : t('pause.busy'),
               'aria-label': t('pause.title'),
               disabled: !stopFn || busy,
               onClick: onClick,
               style: {
                 display: 'inline-flex',
                 alignItems: 'center',
                 gap: 4,
                 height: 26,
                 padding: '0 10px',
                 borderRadius: 7,
                 border: '1px solid #c0392b',
                 background: busy ? '#faeaea' : 'transparent',
                 color: '#c0392b',
                 cursor: !stopFn || busy ? 'default' : 'pointer',
                 fontSize: 12,
                 whiteSpace: 'nowrap',
                 opacity: !stopFn || busy ? 0.55 : 1,
               },
             },
             h('span', { style: { fontSize: 13, lineHeight: 1 } }, '■'),
             t('pause.title'),
           )
         }

         var GRAPH_W = 320
        var GRAPH_H = 300
        // The graph pane gets a real box instead of a 300px strip. The zoom range lives
        // at module scope, next to the helpers that clamp it.
        var GRAPH_VIEW_H = 420
        var GRAPH_COLORS = ['#3b7ddd', '#3fa45b', '#c0392b', '#d68910', '#8e44ad', '#16a085']

        function GraphView(props) {
          var nodes = (props && props.nodes) || []
          var onSelect = props && props.onSelect
          var canvas = pdshGraphCanvas(nodes.length)
          var model = React.useMemo(function () {
            var links = pdshGraphLinks(nodes)
            return { links: links, points: pdshGraphLayout(nodes, links, { width: canvas.width, height: canvas.height, padding: 34, iterations: 260 }) }
          }, [nodes, canvas.width, canvas.height])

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

          // Every node carries what the caption plan needs, and the plan decides who
          // gets a sentence: overlapping labels were the whole reason the picture read
          // as noise. A skipped node still shows its caption while hovered.
          var items = nodes.map(function (node) {
            var point = positions[node.id] || { x: 0, y: 0 }
            var deg = degree[node.id] || 0
            return { id: node.id, title: node.title || '', x: point.x, y: point.y, radius: 5 + Math.min(5, deg), degree: deg }
          })
          var labels = React.useMemo(function () {
            return pdshGraphLabelPlan(items, { width: canvas.width, height: canvas.height, fontSize: 11, maxChars: 12 })
          }, [nodes, model.points])
          var labelSet = {}
          labels.forEach(function (id) {
            labelSet[id] = true
          })

          var viewState = React.useState(null)
          var view = viewState[0]
          var setView = viewState[1]
          var hoverState = React.useState('')
          var hover = hoverState[0]
          var setHover = hoverState[1]
          var boxRef = React.useRef(null)
          var dragRef = React.useRef(null)

          // Zoom is the answer to 'the picture is unreadable': the fit frames the whole
          // graph, the wheel takes you into a dense cluster, and drag moves the frame.
          var fit = function () {
            var box = boxRef.current
            var visibleWidth = box && box.clientWidth > 0 ? box.clientWidth : canvas.width
            var visibleHeight = box && box.clientHeight > 0 ? box.clientHeight : canvas.height
            setView(pdshGraphFit(canvas.width, canvas.height, visibleWidth, visibleHeight, { padding: 14 }))
          }

          React.useEffect(function () {
            fit()
          }, [canvas.width, canvas.height])

          React.useEffect(function () {
            var box = boxRef.current
            if (!box || typeof box.addEventListener !== 'function') return
            var onWheel = function (event) {
              event.preventDefault()
              var rect = box.getBoundingClientRect()
              var atX = event.clientX - rect.left
              var atY = event.clientY - rect.top
              var factor = event.deltaY < 0 ? 1.18 : 1 / 1.18
              setView(function (previous) {
                var from = previous || pdshGraphFit(canvas.width, canvas.height, rect.width, rect.height, { padding: 14 })
                var zoom = pdshGraphZoom(from.zoom, factor)
                var ratio = zoom / (from.zoom > 0 ? from.zoom : zoom)
                return { zoom: zoom, x: atX - ratio * (atX - from.x), y: atY - ratio * (atY - from.y) }
              })
            }
            box.addEventListener('wheel', onWheel, { passive: false })
            return function () {
              box.removeEventListener('wheel', onWheel)
            }
          }, [canvas.width, canvas.height])

          var onDown = function (event) {
            if (event && event.button !== 0) return
            dragRef.current = { x: event.clientX, y: event.clientY, fromX: (view && view.x) || 0, fromY: (view && view.y) || 0 }
          }
          var onMove = function (event) {
            var drag = dragRef.current
            if (!drag) return
            setView(function (previous) {
              var base = previous || { zoom: 1, x: 0, y: 0 }
              return { zoom: base.zoom, x: drag.fromX + (event.clientX - drag.x), y: drag.fromY + (event.clientY - drag.y) }
            })
          }
          var onUp = function () {
            dragRef.current = null
          }
          var zoomBy = function (factor) {
            setView(function (previous) {
              var base = previous || { zoom: 1, x: 0, y: 0 }
              var zoom = pdshGraphZoom(base.zoom, factor)
              var ratio = zoom / (base.zoom > 0 ? base.zoom : zoom)
              var box = boxRef.current
              var centreX = box && box.clientWidth > 0 ? box.clientWidth / 2 : canvas.width / 2
              var centreY = box && box.clientHeight > 0 ? box.clientHeight / 2 : canvas.height / 2
              return { zoom: zoom, x: centreX - ratio * (centreX - base.x), y: centreY - ratio * (centreY - base.y) }
            })
          }

          var framed = view || pdshGraphFit(canvas.width, canvas.height, GRAPH_W, GRAPH_H, { padding: 14 })
          var transform = 'translate(' + Math.round(framed.x) + ',' + Math.round(framed.y) + ') scale(' + framed.zoom + ')'

          return h(
            'div',
            { style: { padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 } },
            h(
              'div',
              {
                ref: boxRef,
                onPointerDown: onDown,
                onPointerMove: onMove,
                onPointerUp: onUp,
                onPointerLeave: onUp,
                style: {
                  position: 'relative',
                  height: GRAPH_VIEW_H,
                  overflow: 'hidden',
                  border: '1px solid ' + C.line,
                  borderRadius: 6,
                  cursor: 'grab',
                  touchAction: 'none',
                },
              },
              h(
                'svg',
                { width: '100%', height: '100%', style: { display: 'block' } },
                h(
                  'g',
                  { transform: transform },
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
                    var caption = labelSet[node.id] || hover === node.id
                    return h(
                      'g',
                      {
                        key: node.id,
                        onClick: function () {
                          if (typeof onSelect === 'function') onSelect(node)
                        },
                        onMouseEnter: function () {
                          setHover(node.id)
                        },
                        onMouseLeave: function () {
                          setHover('')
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
                      caption
                        ? h(
                            'text',
                            {
                              x: point.x,
                              y: point.y + radius + 13,
                              textAnchor: 'middle',
                              fontSize: 11,
                              fill: hover === node.id ? C.text : C.sub,
                              style: { paintOrder: 'stroke', stroke: C.bg, strokeWidth: 3 },
                            },
                            pdshGraphLabel(node.title, 12),
                          )
                        : null,
                    )
                  }),
                ),
              ),
              h(
                'div',
                { style: { position: 'absolute', top: 6, right: 6, display: 'flex', gap: 4 } },
                button(t('board.zoomOut'), function () {
                  zoomBy(1 / 1.25)
                }, { title: t('board.zoomOut') }),
                button(t('board.zoomIn'), function () {
                  zoomBy(1.25)
                }, { title: t('board.zoomIn') }),
                button(t('board.zoomReset'), fit, { title: t('board.zoomReset') }),
              ),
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
          // 作用域：项目记忆 / 全局记忆。全局记忆跨项目共享，用同一套节点格式。
          var scopeState = React.useState('project')
          var scope = scopeState[0]
          var setScope = scopeState[1]

          var projectRoot = data && data.status && data.status.root ? data.status.root : undefined
          var root = scope === 'global' ? '~global' : projectRoot
          var projects = (data && data.projects) || []

          var load = React.useCallback(function (nextQuery, rootOverride, scopeOverride) {
            var target = rootOverride || selected || undefined
            var effectiveScope = scopeOverride || scope
            apiGet('state', { session: sessionId, root: target }).then(function (payload) {
              setData(payload)
              var activeRoot = payload && payload.status && payload.status.root
              var wanted = effectiveScope === 'global' ? { scope: 'global' } : activeRoot ? { root: activeRoot } : null
              if (!wanted) {
                setNodes([])
                return
              }
              apiGet('memory.list', Object.assign({}, wanted, { q: nextQuery || '', limit: PDSH_BOARD_LIMIT })).then(function (list) {
                // 看板列现行大点；被自动合并取代的小点仍留在磁盘，可从正文「出处」追溯。
                setNodes((list && list.nodes) || [])
              })
            })
          }, [sessionId, selected, scope])

          React.useEffect(function () {
            load('')
          }, [load])

          function reindex() {
            if (!root) return
            setNotice(t('settings.running'))
            apiPost('memory.reindex', scope === 'global' ? { scope: 'global', force: false } : { root: root, force: false }).then(function (report) {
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
                h('div', { style: pdshWrapStyle({ fontSize: 11, color: C.sub }) }, detail.id + ' · ' + (detail.created || '')),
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
                    width: '100%',
                    boxSizing: 'border-box',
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
            var summary = node.summary || ''
            return h(
              'div',
              {
                key: node.id,
                onClick: function () {
                  open(node.id)
                },
                style: pdshWrapStyle({ padding: '9px 12px', borderBottom: '1px solid ' + C.line, cursor: 'pointer' }),
              },
              h(
                'div',
                { title: node.title, style: Object.assign({ fontSize: 12, color: C.text, marginBottom: 3 }, pdshClampStyle(2)) },
                node.title,
              ),
              h(
                'div',
                { title: summary, style: Object.assign({ fontSize: 11, color: C.sub, lineHeight: 1.55 }, pdshClampStyle(3)) },
                summary || '—',
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 5, marginTop: 5, flexWrap: 'wrap' } },
                (node.tags || []).map(function (value) {
                  return chip(String(value))
                }),
                h(
                  'span',
                  {
                    title: node.id,
                    style: {
                      fontSize: 10,
                      color: C.sub,
                      marginLeft: 'auto',
                      maxWidth: '45%',
                      flex: 'none',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  node.id,
                ),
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
                      justifyContent: 'space-between',
                      gap: 8,
                      minWidth: 0,
                      padding: '6px 12px',
                      background: C.layer,
                      borderBottom: '1px solid ' + C.line,
                      cursor: 'pointer',
                      fontSize: 11,
                      color: C.sub,
                      position: 'sticky',
                      top: 0,
                      zIndex: 1,
                    },
                  },
                  h(
                    'span',
                    {
                      title: group.task || t('board.unassigned'),
                      style: {
                        flex: 1,
                        minWidth: 0,
                        fontWeight: 600,
                        color: C.text,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    (shut ? '▸ ' : '▾ ') + (group.task || t('board.unassigned')),
                  ),
                  h('span', { style: { flex: 'none' } }, t('board.groupCount', { n: group.nodes.length })),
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
              { style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 12px', borderBottom: '1px solid ' + C.line } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' } },
                h(
                  'strong',
                  { style: { fontSize: 12, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  t('board.title'),
                ),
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
                          minWidth: 0,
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
                button(t('board.scopeProject'), function () {
                  setScope('project')
                  setNodes([])
                  load(query, undefined, 'project')
                }, { primary: scope === 'project', title: t('board.scopeProject') }),
                button(t('board.scopeGlobal'), function () {
                  setScope('global')
                  setNodes([])
                  load(query, undefined, 'global')
                }, { primary: scope === 'global', title: t('board.scopeGlobalHint') }),
                input(query, function (value) {
                  setQuery(value)
                  load(value)
                }, { placeholder: t('board.search'), width: 150 }),
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' } },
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
                h('span', { style: { flex: 1 } }),
                button(t('board.reindex'), reindex),
                button(t('board.export'), exportMemory),
                button(t('board.refresh'), function () {
                  load(query, root)
                }),
              ),
            ),
            h(
              'div',
              {
                style: {
                  fontSize: 11,
                  color: C.sub,
                  padding: '5px 12px',
                  borderBottom: '1px solid ' + C.line,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  flexWrap: 'wrap',
                  minWidth: 0,
                },
              },
              // The list is capped, so say "shown" instead of presenting the page
              // size as the number of nodes that exist.
              h(
                'span',
                { style: { flex: 'none' } },
                nodes.length >= PDSH_BOARD_LIMIT
                  ? t('board.shownCap', { n: nodes.length })
                  : t('board.shown', { n: nodes.length }),
              ),
              health
                ? h('span', { style: { flex: 'none' } }, t('board.health') + ': ' + (health.stale ? t('board.healthBad') : t('board.healthOk')))
                : null,
              data && data.auto && (data.auto.queued || data.auto.fired || data.auto.skipped)
                ? h(
                    'span',
                    {
                      title: data.auto.lastReason ? t('board.auto') + ': ' + data.auto.lastReason : undefined,
                      style: { minWidth: 0, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                    },
                    t('board.autoStats', {
                      queued: data.auto.queued || 0,
                      fired: data.auto.fired || 0,
                      skipped: data.auto.skipped || 0,
                    }) + (data.auto.lastReason ? ' · ' + data.auto.lastReason : ''),
                  )
                : null,
              data && data.compact && data.compact.available === false
                ? h('span', { title: data.compact.unavailableReason || '', style: { flex: 'none', color: '#c0392b' } }, t('board.compactOff'))
                : null,
              data && data.compact && data.compact.available !== false && data.compact.self === true && data.compact.platform === false
                ? h('span', { title: data.compact.unavailableReason || '', style: { flex: 'none', color: C.sub } }, t('board.compactSelf'))
                : null,
              notice
                ? h('span', { style: { color: C.accent, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, notice)
                : null,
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
            var timer = setInterval(load, pollInterval(15000, 60000))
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
          var comp = data && data.computer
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
            comp && comp.run
              ? h(
                  'span',
                  {
                    title: (comp.run.goal || '') + (comp.kindsText ? ' · ' + comp.kindsText : '') + (comp.advice ? ' · ' + comp.advice : ''),
                    style: comp.remaining === 0 ? { color: '#c0392b' } : null,
                  },
                  '· ' + t('dock.computer', { n: comp.used, b: comp.budget, t: comp.tokens }),
                )
              : null,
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
          var data = pdshPayloadOf(props)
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

        // pdsh_issue 在消息流里只留一条只读摘要（对话可追溯）；可点选的回答卡
        // 只在输入框上方的 IssueOverlayCard 里渲染，避免两处重复、也不挡消息。
        function IssueCard(props) {
          var data = pdshPayloadOf(props)
          var issue = data && data.issue
          if (!issue) return null
          var done = issue.status === 'answered' || issue.status === 'closed'
          return h('div', { style: { border: '1px solid ' + C.line, borderRadius: 8, padding: '7px 10px', margin: '4px 0', background: C.layer, color: C.sub, fontSize: 12 } },
            h('div', { style: { fontWeight: 600, marginBottom: 4, color: C.text } },
              (done ? '已拍板 · ' : '待拍板（请在输入框上方点选）· ') + issue.id),
            h('div', { style: { lineHeight: 1.5 } }, issue.title || issue.question),
            done && issue.answer ? h('div', { style: { marginTop: 4, color: C.text } }, '回答：' + issue.answer) : null,
          )
        }


        // 输入框上方的待拍板卡：从 state 的 open issues 渲染成可点选按钮，鼠标点一下即回答。
        // 和消息流里的 IssueCard 分开——这张常驻在输入框上方（conversation.input.overlay），
        // 只在那～个 session 有 open issue 时出现，回答后随下一轮 state 轮询消失。
        function IssueOverlayCard(props) {
          var sessionId = props && props.sessionId
          var state = React.useState(null)
          var data = state[0]
          var setData = state[1]
          var busyState = React.useState(false)
          var busy = busyState[0]
          var setBusy = busyState[1]
          var errState = React.useState('')
          var err = errState[0]
          var setErr = errState[1]
          // 自由输入答案：选项之外，用户还能自己写答案或用「其他」补充说明。
          var draftState = React.useState('')
          var draft = draftState[0]
          var setDraft = draftState[1]
          var load = React.useCallback(function () {
            apiGet('state', { session: sessionId })
              .then(function (payload) { setData((payload && payload.issues) || []) })
              .catch(function () { setData([]) })
          }, [sessionId])
          React.useEffect(function () {
            load()
            var timer = setInterval(load, pollInterval(2500, 12000))
            return function () { clearInterval(timer) }
          }, [load])

          var dismissed = pdshDismissedIssues(sessionId)
          var issues = (Array.isArray(data) ? data : []).filter(function (x) {
            return x && x.id && dismissed.indexOf(x.id) < 0
          })
          // 只显示最近一张未回答的卡：一次拍板一件事，不堆一叠。
          var issue = issues.length ? issues[0] : null
          if (!issue) return null

          function drop(id) {
            setData(function (prev) { return (prev || []).filter(function (x) { return x.id !== id }) })
            setDraft('')
          }
          function submit(answer, option) {
            if (!answer || busy) return
            setBusy(true); setErr('')
            apiPost('issue.answer', { id: issue.id, answer: answer, option: option || null, root: issue.root || undefined, session: sessionId })
              .then(function (r) {
                if (r && r.ok) {
                  drop(issue.id)
                  // 点卡的同一时刻就唤醒投递器，把答复立刻注入，不等下一轮轮询。
                  notifyContinueChanged()
                  load()
                }
                else setErr(String((r && r.reason) || '回答失败'))
              })
              .catch(function (e) { setErr(String((e && e.message) || e)) })
              .then(function () { setBusy(false) })
          }
          function later() {
            pdshDismissIssues(sessionId, [issue.id])
            drop(issue.id)
          }
          // 定位：overlay 锚点在输入框卡片顶部（position:absolute;height:0）。
          // top:0 让卡片盖在【输入框自身】上方（属于输入框区域），绝不浮到
          // 输入框上面去压消息流；不透明实色背景，盖住输入框而不透底。
          // 卡片刻意做高、选项垂直排列——用户反馈原来横排挤成一团、点不准。
          var surface = 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, #ffffff))'
          var options = pdshIssueOptions(issue.options)
          var optCard = function (opt) {
            return h(
              'button',
              {
                type: 'button',
                key: opt,
                disabled: busy,
                onClick: function () { submit(opt, opt) },
                title: '点选即回答',
                style: {
                  display: 'block', width: '100%', textAlign: 'left',
                  minHeight: 40, padding: '9px 14px', marginTop: 8,
                  borderRadius: 9, border: '1px solid ' + C.line,
                  background: C.bg, color: C.text,
                  fontSize: 13, lineHeight: 1.5, cursor: busy ? 'default' : 'pointer',
                  opacity: busy ? 0.55 : 1,
                },
              },
              opt,
            )
          }
          var submitDraft = function () {
            var text = String(draft || '').trim()
            if (text) submit(text, null)
          }
          return h(
            'div',
            {
              'aria-label': '待拍板 · ' + issue.id,
              style: {
                position: 'absolute', top: 0, left: 0, right: 0,
                zIndex: 1200, maxWidth: '100%', boxSizing: 'border-box',
                borderRadius: 12, padding: '16px 18px',
                background: surface,
                color: C.text, fontSize: 14,
                boxShadow: 'var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,.3))',
                border: '1px solid var(--dsw-alias-border-l1, #e4e7ec)',
              },
            },
            h('div', { style: { fontWeight: 700, fontSize: 15, marginBottom: 8, color: C.text } }, '需要你拍板'),
            h('div', { style: { fontWeight: 600, marginBottom: 8, lineHeight: 1.5 } },
              issue.title || issue.question),
            issue.context ? h('div', { style: { color: C.sub, fontSize: 13, lineHeight: 1.6, marginBottom: 8, maxHeight: 120, overflowY: 'auto' } }, issue.context) : null,
            err ? h('div', { style: { color: '#c0392b', fontSize: 13, marginBottom: 8 } }, err) : null,
            options.map(optCard),
            // 自由输入：输入框 + 发送按钮，满足「有用户输入答案的选项和之后输入框」。
            h('div', { style: { display: 'flex', gap: 8, marginTop: 12 } },
              h('input', {
                type: 'text',
                value: draft,
                placeholder: '或直接输入你的答案…',
                disabled: busy,
                onChange: function (e) { setDraft(e.target.value) },
                onKeyDown: function (e) { if (e.key === 'Enter') submitDraft() },
                style: {
                  flex: 1, minWidth: 0, height: 34, padding: '0 12px',
                  borderRadius: 8, border: '1px solid ' + C.line,
                  background: C.bg, color: C.text, fontSize: 13, outline: 'none',
                },
              }),
              button('发送', submitDraft, { primary: true, disabled: busy || !String(draft || '').trim() }),
            ),
            h('div', { style: { marginTop: 10 } }, button('稍后', later, { disabled: busy })),
          )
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
                  // 决策卡答复（issue-answer）是用户主动提交的，不必等 150ms
                  // 让输入框动画走完——点卡即送回，避免「答复还要排队」的观感。
                  var settle = next.kind === 'issue-answer' ? 0 : 150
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
                  }, settle)
                })
                .catch(release)
            }
            var timer = setInterval(check, pollInterval(3000, 15000))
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

        // ------------------------------------------------------------- sound player
        // 挂在每个会话的 composer.dock（会话作用域）：按 session 拉增量通知事件，
        // 命中勾选的事件就播一声。播放只在用户 Theatre/非静音且有 AudioContext 时发生，
        // 任何异常都吞掉——提示音是增强，绝不能把会话搞崩。
        function playTones(tones, volume) {
          try {
            var Ctx = window.AudioContext || window.webkitAudioContext
            if (!Ctx) return
            var audio = new Ctx()
            var start = audio.currentTime
            tones.forEach(function (tone) {
              var osc = audio.createOscillator()
              var gain = audio.createGain()
              osc.type = tone.wave || 'sine'
              osc.frequency.value = tone.freq
              var at = start + (tone.at || 0)
              var peak = Math.max(0, Math.min(1, volume))
              gain.gain.setValueAtTime(0.0001, at)
              gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * 0.3), at + 0.01)
              gain.gain.exponentialRampToValueAtTime(0.0001, at + tone.dur)
              osc.connect(gain)
              gain.connect(audio.destination)
              osc.start(at)
              osc.stop(at + tone.dur + 0.02)
            })
            setTimeout(function () { try { audio.close() } catch (error) {} }, 1600)
          } catch (error) { /* 浏览器禁止自动播放等：忽略 */ }
        }

        function playCustom(dataUrl, volume) {
          try {
            var audio = new Audio(dataUrl)
            audio.volume = Math.max(0, Math.min(1, volume))
            var promise = audio.play()
            if (promise && typeof promise.catch === 'function') promise.catch(function () {})
          } catch (error) { /* 忽略 */ }
        }

        function SoundPlayer(props) {
          var sessionId = props && props.sessionId
          var cursorRef = React.useRef(0)
          var primedRef = React.useRef(false)
          React.useEffect(function () {
            if (!sessionId) return undefined
            var disposed = false
            var inflight = false
            function tick() {
              if (disposed || inflight) return
              inflight = true
              apiGet('state', { session: sessionId })
                .then(function (payload) {
                  if (disposed) return null
                  var config = (payload && payload.status && payload.status.config) || {}
                  var local = pdshSoundLoadLocal()
                  return apiGet('sound.events', { session: sessionId, after: cursorRef.current })
                    .then(function (result) {
                      if (disposed || !result || !result.ok) return
                      var events = result.events || []
                      if (Number.isFinite(Number(result.seq))) cursorRef.current = Number(result.seq)
                      // 首次挂载只对齐游标，不 replay 历史事件（否则每次开页面都响一串）。
                      if (!primedRef.current) {
                        primedRef.current = true
                        return
                      }
                      var volume = Number(config.soundVolume)
                      if (!Number.isFinite(volume)) volume = 0.5
                      events.forEach(function (event) {
                        if (!pdshSoundShouldPlay(event.kind, config, local)) return
                        if (String(config.soundPreset || 'chime') === 'custom') {
                          if (local.customDataUrl) playCustom(local.customDataUrl, volume)
                        } else {
                          playTones(pdshSoundTones(config.soundPreset || 'chime', event.kind), volume)
                        }
                      })
                    })
                })
                .catch(function () {})
                .then(function () { inflight = false })
            }
            var timer = setInterval(tick, 2500)
            tick()
            return function () { disposed = true; clearInterval(timer) }
          }, [sessionId])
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
          var autoConsolidateBusyState = React.useState(false)
          var autoConsolidateBusy = autoConsolidateBusyState[0]
          var setAutoConsolidateBusy = autoConsolidateBusyState[1]
          var sectionState = React.useState('overview')
          var activeSection = sectionState[0]
          var setActiveSection = sectionState[1]

          var backupsState = React.useState([])
          var backups = backupsState[0]
          var setBackups = backupsState[1]
          var pluginState = React.useState([])
          var pluginList = pluginState[0]
          var setPluginList = pluginState[1]
          var pickedState = React.useState({})
          var picked = pickedState[0]
          var setPicked = pickedState[1]
          var promptTextState = React.useState('')
          var promptText = promptTextState[0]
          var setPromptText = promptTextState[1]
          var promptModesState = React.useState([])
          var promptModes = promptModesState[0]
          var setPromptModes = promptModesState[1]
          var updateInfoState = React.useState(null)
          var updateInfo = updateInfoState[0]
          var setUpdateInfo = updateInfoState[1]
          // 提示音的本地配置（事件勾选 + 自定义音频 data URL），存浏览器 localStorage。
          var soundLocalState = React.useState(pdshSoundLoadLocal)
          var soundLocal = soundLocalState[0]
          var setSoundLocal = soundLocalState[1]
          function patchSoundLocal(patch) {
            setSoundLocal(function (prev) {
              var next = Object.assign({}, prev, patch)
              pdshSoundSaveLocal(next)
              return next
            })
          }
          // 漫游额外种子草稿：多行文本，逐字符保存会在每个按键写盘 + 刷
          // config.save 的提交；所以只在用户点「保存」时写一次。留空 = 全靠
          // 记忆派生 + 兜底词（话题自己找，不用填查询词）。
          var roamSeedsDraftState = React.useState('')
          var roamSeedsDraft = roamSeedsDraftState[0]
          var setRoamSeedsDraft = roamSeedsDraftState[1]
          // pdsh_search 的 key 输入草稿：掩码回显来自 data.search.keys，明文只在本地草稿里。
          var searchKeyDraftState = React.useState({})
          var searchKeyDraft = searchKeyDraftState[0]
          var setSearchKeyDraft = searchKeyDraftState[1]
          function setSearchKey(name, value) {
            setSearchKeyDraft(function (prev) {
              var next = Object.assign({}, prev)
              next[name] = value
              return next
            })
          }

          // 设置页必须钉死一个项目根：`/state` 不带 session 时会解析到「最近一次会话的
          // 项目」，不同项目各自一份配置。不钉住的话，保存时写进 A，下轮 load 又解析到
          // B，输入框就显示回 B 的默认值——看起来像「设置自动恢复默认」。
          var pinnedRootState = React.useState(null)
          var pinnedRoot = pinnedRootState[0]
          var setPinnedRoot = pinnedRootState[1]
          // 配置作用域：project = 改动只写本项目；global = 写全局默认
          // （~/.dsh/powerdsh/config.json），所有没单独设置过的项目跟随。
          var configScopeState = React.useState(pdshLoadConfigScope())
          var configScope = configScopeState[0]
          var setConfigScope = configScopeState[1]
          function patchConfigScope(scope) {
            setConfigScope(scope)
            pdshSaveConfigScope(scope)
          }

          var load = React.useCallback(function () {
            var params = pinnedRoot ? { root: pinnedRoot } : undefined
            apiGet('state', params).then(function (payload) {
              setData(payload)
              var activeCfg = (payload && payload.status && payload.status.config) || {}
              if (typeof activeCfg.roamSeeds === 'string') setRoamSeedsDraft(activeCfg.roamSeeds)
              var activeRoot = (payload && payload.status && payload.status.root) || pinnedRoot
              if (!activeRoot) return
              apiGet('backup.list', { root: activeRoot }).then(function (list) {
                if (list && list.ok) setBackups(list.backups || [])
              }, function () {})
              apiGet('prompt', { root: activeRoot }).then(function (payload) {
                var info = payload && payload.prompt
                if (!info) return
                setPromptText(info.project || '')
                setPromptModes((info.modes || []).map(function (mode) { return mode.id }))
              }, function () {})
              apiGet('update.guard').then(function (payload) {
                if (payload && payload.ok) setUpdateInfo(payload.status || null)
              }, function () {})
              apiGet('plugins.list', { root: activeRoot }).then(function (payload) {
                var list = (payload && payload.plugins) || []
                var saved = payload && payload.savedPluginNames
                setPluginList(list)
                setPicked(function (prev) {
                  var next = Object.assign({}, prev)
                  list.forEach(function (item) {
                    var key = item.profile + ':' + item.name
                    if (next[key] !== undefined) return
                    // 有保存过的选择就沿用，没有才默认全选。
                    next[key] = Array.isArray(saved)
                      ? saved.indexOf(key) >= 0 || saved.indexOf(item.name) >= 0
                      : true
                  })
                  return next
                })
              }, function () {})
            })
          }, [pinnedRoot])
          React.useEffect(function () {
            load()
          }, [load])

          var status = (data && data.status) || {}
          // 全局模式下展示全局层（DEFAULT + 全局文件），保存也写全局；
          // 项目模式下展示合并生效值（DEFAULT ← 全局 ← 项目覆盖）。
          var config = (configScope === 'global' ? ((data && data.globalConfig) || {}) : status.config) || {}
          var projects = (data && data.projects) || []
          React.useEffect(function () {
            if (!pinnedRoot && status.root) setPinnedRoot(status.root)
          }, [pinnedRoot, status.root])
          var root = pinnedRoot || status.root
          var stats = data && data.stats
  var cost = data && data.cost
          var retryInfo = (data && data.retry) || {}
          var retryCfg = retryInfo.config || {}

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
          function runAutoConsolidateNow() {
            if (!root || autoConsolidateBusy) return
            setAutoConsolidateBusy(true)
            apiPost('memory.auto-consolidate', { root: root, apply: true })
              .then(function (result) {
                setAutoConsolidateBusy(false)
                if (result && result.ok === true) {
                  var n = result.merged ? result.merged.length : 0
                  var saved = result.mergedNodes || 0
                  setNotice(n ? t('settings.autoConsolidateDone').replace('{groups}', String(n)).replace('{nodes}', String(saved)) : t('settings.autoConsolidateNone'))
                  load()
                  return
                }
                setNotice(t('settings.saveFailed') + ': ' + failureText(result))
              })
              .catch(function (error) {
                setAutoConsolidateBusy(false)
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }
          function saveConfig(patch) {
            if (!root) {
              setNotice(t('settings.noRoot'))
              return
            }
            apiPost('config.save', Object.assign({ root: root }, patch, configScope === 'global' ? { scope: 'global' } : {}))
              .then(function (result) {
                if (result && result.ok === true) {
                  // 服务端把不认识的键放进 rejected 也照样返回 ok:true（HTTP 层永远 200）。
                  // 不检查 rejected 的话，旧版插件进程收到新配置键时会「静默丢弃」，
                  // 界面 reload 后值弹回原样——用户看到的就是「开关打不开、数字改不了」。
                  if (Array.isArray(result.rejected) && result.rejected.length) {
                    setNotice(t('settings.saveRejected') + ': ' + result.rejected.join(', '))
                    load()
                    return
                  }
                  setNotice('')
                  load()
                  return
                }
                // A dead project root used to look like "the switch does nothing".
                setNotice(t('settings.saveFailed') + ': ' + failureText(result))
              })
              .catch(function (error) {
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }
          function savePromptText() {
            if (!root) {
              setNotice(t('settings.noRoot'))
              return
            }
            apiPost('prompt.save', { root: root, text: promptText })
              .then(function (result) {
                if (result && result.ok === true) {
                  setNotice(t('settings.customPromptSaved').replace('{n}', String(promptText.trim().length)))
                  load()
                  return
                }
                setNotice(t('settings.saveFailed') + ': ' + failureText(result))
              })
              .catch(function (error) {
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }

          // 路由不存在 = 面板比主机新：新的 host 代码要重启 DSH 才加载。
          function failureText(result, fallback) {
            var raw = result && (result.error || result.reason)
            if (!raw) return fallback || '?'
            if (/unknown action/i.test(String(raw))) return t('settings.restartNeeded')
            return String(raw)
          }

          // 搜索 key 走独立全局文件（~/.dsh/powerdsh/search.json），不带 root、不进 git。
          function saveSearchKey(name) {
            var patch = {}
            patch[name] = searchKeyDraft[name] === undefined ? '' : searchKeyDraft[name]
            apiPost('search.config.save', patch)
              .then(function (result) {
                if (result && result.ok === true) {
                  setNotice('')
                  setSearchKey(name, '')
                  load()
                  return
                }
                setNotice(t('settings.saveFailed') + ': ' + failureText(result))
              })
              .catch(function (error) {
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }

          function searchKeyRow(label, name) {
            var masked = (data && data.search && data.search.keys && data.search.keys[name]) || ''
            var fromEnv = Boolean(data && data.search && data.search.envSet && data.search.envSet[name])
            var control = h(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              input(searchKeyDraft[name] || masked || '', function (value) { setSearchKey(name, value) }, { width: 180 }),
              button(t('settings.customPromptSave'), function () { saveSearchKey(name) }),
              fromEnv ? h('span', { style: { fontSize: 10, color: C.sub } }, 'env') : null,
            )
            return row(label, control)
          }

          // 重试配置是全局的（~/.dsh/powerdsh/retry.json），不走 config.save。
          function saveRetry(patch) {
            apiPost('retry.save', patch)
              .then(function (result) {
                if (result && result.ok === true) {
                  setNotice('')
                  load()
                  return
                }
                setNotice(t('settings.saveFailed') + ': ' + failureText(result))
              })
              .catch(function (error) {
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }

          // 勾选状态要能跨刷新/重启：直接写项目配置，不走 saveConfig（那会整页重载）。
          function persistPicked(map) {
            if (!root) return
            var names = Object.keys(map).filter(function (key) { return map[key] })
            apiPost('config.save', { root: root, backupPluginNames: names }).catch(function () {})
          }

          function pruneOrphans(apply) {
            if (!root) return
            apiPost('backup.prune', { root: root, apply: Boolean(apply) })
              .then(function (report) {
                if (!report || report.ok !== true) {
                  setNotice(t('settings.saveFailed') + ': ' + failureText(report))
                  return
                }
                var mb = Math.round(((report.bytes || 0) / 1048576) * 10) / 10
                if (!apply) {
                  setNotice(t('settings.backupPruneScan') + ': ' + ((report.orphans || []).length) + ' · ' + mb + 'MB')
                  return
                }
                setNotice(t('settings.backupPruneDone') + ': ' + (report.removed || 0) + ' · ' + mb + 'MB')
                load()
              })
              .catch(function (error) {
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }

          function exportBackupNow(withPluginCode) {
            if (!root) {
              setNotice(t('settings.noRoot'))
              return
            }
            var selectedNames = Object.keys(picked).filter(function (key) { return picked[key] })
            if (withPluginCode && !selectedNames.length) {
              setNotice(t('settings.backupPickPlugin'))
              return
            }
            setNotice(t('settings.backupWorking'))
            apiPost('backup.export', {
              root: root,
              includePlugins: true,
              includePluginCode: Boolean(withPluginCode),
              pluginNames: withPluginCode ? selectedNames : undefined,
            })
              .then(function (result) {
                if (!result || result.ok !== true) {
                  setNotice(t('settings.saveFailed') + ': ' + failureText(result))
                  return
                }
                var codeCount = (result.pluginCode || []).length
                setNotice(t('settings.backupDone') + ': ' + result.relative + (codeCount ? ' · ' + t('settings.backupPluginCount') + ' ' + codeCount : ''))
                load()
              })
              .catch(function (error) {
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }

          function restoreFromBackup(file, apply) {
            if (!root || !file) return
            apiPost('backup.restore', { root: root, file: file, mode: 'merge', apply: Boolean(apply) })
              .then(function (report) {
                if (!report || report.ok !== true) {
                  setNotice(t('settings.saveFailed') + ': ' + failureText(report))
                  return
                }
                if (!apply) {
                  setNotice(t('settings.backupDryRun') + ' · ' + t('settings.backupWrite') + ' ' + (report.writeCount || 0) + ' · ' + t('settings.backupDelete') + ' ' + (report.deleteCount || 0))
                  return
                }
                setNotice(t('settings.backupRestored') + ': ' + (report.restored || 0))
                load()
              })
              .catch(function (error) {
                setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
              })
          }


          var content = [
            __pdshSectionMark('overview', t('settings.section.overview')),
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
            row(
              t('settings.configScope'),
              h(
                'div',
                { style: { display: 'flex', gap: 6 } },
                button(t('settings.configScopeProject'), function () { patchConfigScope('project') }, { primary: configScope === 'project' }),
                button(t('settings.configScopeGlobal'), function () { patchConfigScope('global') }, { primary: configScope === 'global' }),
              ),
              configScope === 'global' ? t('settings.configScopeGlobalHint') : t('settings.configScopeProjectHint'),
            ),
            root
              ? row(t('settings.autoAuthorize'), toggle(config.autoAuthorize !== false, function (value) {
                  saveConfig({ autoAuthorize: value })
                }), t('settings.autoAuthorizeHint'))
              : null,
            projects.length
              ? row(
                  t('settings.projects'),
                  h(
                    'details',
                    { style: { fontSize: 11, color: C.sub, maxWidth: 300 } },
                    h('summary', { style: { cursor: 'pointer' } }, t('settings.projectsCount', { n: projects.length })),
                    h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6, textAlign: 'right' } },
                      projects.map(function (project) {
                        return h('div', { key: project.root, style: { overflowWrap: 'anywhere' } }, project.title + ' — ' + project.root)
                      }),
                    ),
                  ),
                )
              : null,
            __pdshSectionMark('project', t('settings.groupProject')),
            root
              ? [
                  row(t('settings.autoCommit'), toggle(Boolean(config.autoCommit), function (value) {
                    saveConfig({ autoCommit: value })
                  })),
                  __pdshSectionMark(t('settings.groupMemory'), t('settings.groupMemory')),
                  row(t('settings.inject'), toggle(Boolean(config.injectEnabled), function (value) {
                    saveConfig({ injectEnabled: value })
                  })),
                  row(t('settings.subagents'), toggle(Boolean(config.injectInSubagents), function (value) {
                    saveConfig({ injectInSubagents: value })
                  }), t('settings.subagentsHint')),
                  row(t('settings.journal'), toggle(config.journalTurns !== false, function (value) {
                    saveConfig({ journalTurns: value })
                  }), t('settings.journalHint')),
                  __pdshSectionMark(t('settings.groupAutoConsolidate'), t('settings.groupAutoConsolidate')),
                  row(t('settings.autoConsolidate'), toggle(config.autoConsolidate !== false, function (value) {
                    saveConfig({ autoConsolidate: value })
                  }), t('settings.autoConsolidateHint')),
                  row(t('settings.autoConsolidateMinGroup'), numberInput(config.autoConsolidateMinGroup ?? 3, function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 2) saveConfig({ autoConsolidateMinGroup: Math.floor(parsed) })
                  }, { width: 80 }), t('settings.autoConsolidateMinGroupHint')),
                  row(t('settings.autoConsolidateThreshold'), numberInput(Number(config.autoConsolidateThreshold ?? 0.15), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1) saveConfig({ autoConsolidateThreshold: parsed })
                  }, { width: 80 }), t('settings.autoConsolidateThresholdHint')),
                  row(t('settings.autoConsolidateMaxGroups'), numberInput(config.autoConsolidateMaxGroups ?? 4, function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 20) saveConfig({ autoConsolidateMaxGroups: Math.floor(parsed) })
                  }, { width: 80 }), t('settings.autoConsolidateMaxGroupsHint')),
                  row(t('settings.autoConsolidateModel'), toggle(config.autoConsolidateUseModel === true, function (value) {
                    saveConfig({ autoConsolidateUseModel: value })
                  }), t('settings.autoConsolidateModelHint')),
                  row(t('settings.autoConsolidateNow'), h('button', {
                    type: 'button',
                    disabled: autoConsolidateBusy || !root,
                    onClick: runAutoConsolidateNow,
                    style: { padding: '4px 12px', borderRadius: 6, border: '1px solid ' + C.line, background: C.bg, color: C.text, cursor: 'pointer' },
                  }, autoConsolidateBusy ? '…' : t('settings.autoConsolidateNow'))),
                  row(t('settings.reflect'), toggle(config.reflectEnabled !== false, function (value) {
                    saveConfig({ reflectEnabled: value })
                  }), t('settings.reflectHint')),
                  row(t('settings.quality'), input(config.qualityCommand || '', function (value) {
                    saveConfig({ qualityCommand: value })
                  }, { width: 260, placeholder: t('settings.qualityPlaceholder') }), t('settings.qualityHint')),
                  row(t('settings.qualityTaskOnly'), toggle(config.qualityOnlyWhenTask !== false, function (value) {
                    saveConfig({ qualityOnlyWhenTask: value })
                  }), t('settings.qualityTaskOnlyHint')),
                  __pdshSectionMark(t('settings.groupGuard'), t('settings.groupGuard')),
                  row(t('settings.guard'), toggle(config.systemGuard !== false, function (value) {
                    saveConfig({ systemGuard: value })
                  }), t('settings.guardHint')),
                  row(t('settings.guardNow'), h('span', { style: { fontSize: 11, color: C.sub } }, (data && data.guard && data.guard.line) || '—')),
                  row(t('settings.guardLoad'), input(String(config.systemGuardLoadPerCpu ?? 1.5), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed > 0) saveConfig({ systemGuardLoadPerCpu: parsed })
                  }, { width: 80 })),
                  row(t('settings.guardMem'), input(String(config.systemGuardMemFreeRatio ?? 0.12), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed > 0 && parsed < 1) saveConfig({ systemGuardMemFreeRatio: parsed })
                  }, { width: 80 })),
                  row(t('settings.guardMaxExec'), input(String(config.systemGuardMaxExec ?? 2), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ systemGuardMaxExec: Math.floor(parsed) })
                  }, { width: 80 })),
                  row(t('settings.guardMaxExecGlobal'), input(String(config.systemGuardMaxExecGlobal ?? 6), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ systemGuardMaxExecGlobal: Math.floor(parsed) })
                  }, { width: 80 })),
                  row(t('settings.guardMaxDesktop'), input(String(config.systemGuardMaxDesktop ?? 1), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ systemGuardMaxDesktop: Math.floor(parsed) })
                  }, { width: 80 }), t('settings.guardHint2')),
                  __pdshSectionMark(t('settings.groupRepeat'), t('settings.groupRepeat')),
                  row(t('settings.repeat'), toggle(config.repeatGuard !== false, function (value) {
                    saveConfig({ repeatGuard: value })
                  }), t('settings.repeatHint')),
                  row(t('settings.repeatNow'), h('span', { style: { fontSize: 11, color: C.sub } }, (data && data.repeat && data.repeat.line) || '—')),
                  row(t('settings.repeatOutput'), numberInput(config.repeatOutputMinRepeats ?? 4, function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 2) saveConfig({ repeatOutputMinRepeats: Math.floor(parsed) })
                  }, { width: 80 })),
                  row(t('settings.repeatThinking'), numberInput(config.repeatThinkingMinRepeats ?? 5, function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 2) saveConfig({ repeatThinkingMinRepeats: Math.floor(parsed) })
                  }, { width: 80 })),
                  row(t('settings.repeatRecoveryMax'), numberInput(config.repeatRecoveryMaxRounds ?? status.repeat?.recoveryMax ?? 3, function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 0) saveConfig({ repeatRecoveryMaxRounds: Math.floor(parsed) })
                  }, { width: 80 })),
                  __pdshSectionMark(t('settings.groupRules'), t('settings.groupRules')),
                  row(t('settings.rulesTokens'), input(String(config.rulesTokens || 900), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 100) saveConfig({ rulesTokens: Math.floor(parsed) })
                  }, { width: 90 }), t('settings.rulesTokensHint')),
                  row(t('settings.workflows'), toggle(config.workflows !== false, function (value) {
                    saveConfig({ workflows: value })
                  }), t('settings.workflowsHint')),
                  row(t('settings.globalMemory'), toggle(config.globalMemory !== false, function (value) {
                    saveConfig({ globalMemory: value })
                  }), t('settings.globalMemoryHint')),
                  row(t('settings.globalMemoryTokens'), input(String(config.globalMemoryTokens || 800), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 100) saveConfig({ globalMemoryTokens: Math.floor(parsed) })
                  }, { width: 90 })),
                  __pdshSectionMark(t('settings.groupCoding'), t('settings.groupCoding')),
                  row(t('settings.coding'), toggle(config.codingMode !== false, function (value) {
                    saveConfig({ codingMode: value })
                  }), t('settings.codingHint')),
                  row(t('settings.computer'), toggle(config.computerMode !== false, function (value) {
                    saveConfig({ computerMode: value })
                  }), t('settings.computerHint')),
                  row(t('settings.computerBudget'), input(String(config.computerBudget || 40), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ computerBudget: Math.floor(parsed) })
                  }, { width: 80 }), t('settings.computerBudgetHint')),
                  __pdshSectionMark(t('settings.groupSound'), t('settings.groupSound')),
                  row(t('settings.soundEnabled'), toggle(config.soundEnabled !== false, function (value) {
                    saveConfig({ soundEnabled: value })
                  }), t('settings.soundEnabledHint')),
                  row(t('settings.soundPreset'), select(String(config.soundPreset || 'chime'), [
                    { value: 'chime', label: t('settings.soundPresetChime') },
                    { value: 'bell', label: t('settings.soundPresetBell') },
                    { value: 'click', label: t('settings.soundPresetClick') },
                    { value: 'pop', label: t('settings.soundPresetPop') },
                    { value: 'custom', label: t('settings.soundPresetCustom') },
                    { value: 'none', label: t('settings.soundPresetNone') },
                  ], function (value) { saveConfig({ soundPreset: value }) }, 150)),
                  row(t('settings.soundVolume'), input(String(config.soundVolume === undefined ? 0.5 : config.soundVolume), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) saveConfig({ soundVolume: parsed })
                  }, { width: 80 }), t('settings.soundVolumeHint')),
                  row(t('settings.soundEvents'), h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' } },
                    PDSH_SOUND_EVENTS.map(function (kind) {
                      return h('label', { key: kind, style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 11, color: C.text } },
                        h('input', {
                          type: 'checkbox',
                          checked: (soundLocal.kinds && soundLocal.kinds[kind] !== false),
                          onChange: function (event) {
                            var kinds = Object.assign({}, soundLocal.kinds)
                            kinds[kind] = event.target.checked
                            patchSoundLocal({ kinds: kinds })
                          },
                        }),
                        t('settings.soundEvent.' + pdshSoundKey(kind)),
                      )
                    }),
                  ), t('settings.soundEventsHint')),
                  row(t('settings.soundUpload'), h(
                    'div',
                    { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                    h('input', {
                      type: 'file',
                      accept: 'audio/*',
                      onChange: function (event) {
                        var file = event.target.files && event.target.files[0]
                        if (!file) return
                        if (file.size > 2 * 1024 * 1024) {
                          setNotice(t('settings.soundTooLarge'))
                          return
                        }
                        var reader = new FileReader()
                        reader.onload = function () {
                          patchSoundLocal({ customDataUrl: String(reader.result || '') })
                          setNotice(t('settings.soundUploaded'))
                        }
                        reader.readAsDataURL(file)
                      },
                      style: { fontSize: 11, maxWidth: 200 },
                    }),
                    soundLocal.customDataUrl ? button(t('settings.soundClear'), function () {
                      patchSoundLocal({ customDataUrl: '' })
                    }) : null,
                  ), (soundLocal.customDataUrl ? t('settings.soundUploadedHint') : '') + ' ' + t('settings.soundUploadHint')),
                  row(t('settings.soundTest'), button(t('settings.soundTestGo'), function () {
                    var volume = Number(config.soundVolume)
                    if (!Number.isFinite(volume)) volume = 0.5
                    if (String(config.soundPreset || 'chime') === 'custom') {
                      if (soundLocal.customDataUrl) playCustom(soundLocal.customDataUrl, volume)
                      else setNotice(t('settings.soundNoCustom'))
                    } else {
                      playTones(pdshSoundTones(config.soundPreset || 'chime', 'turn-complete'), volume)
                    }
                  })),
                  __pdshSectionMark(t('settings.groupSearch'), t('settings.groupSearch')),
                  row(t('settings.searchEnabled'), toggle(config.searchEnabled !== false, function (value) {
                    saveConfig({ searchEnabled: value })
                  }), t('settings.searchEnabledHint')),
                  row(t('settings.searchWebEngine'), select(config.searchWebEngine || 'auto', [
                    { value: 'auto', label: 'auto（免 key）' },
                    { value: 'brave', label: 'brave（需 key）' },
                  ], function (value) { saveConfig({ searchWebEngine: value }) }, 130), t('settings.searchWebEngineHint')),
                  row(t('settings.searchAcademicProvider'), select(config.searchAcademicProvider || 'crossref', [
                    { value: 'crossref', label: 'crossref' },
                    { value: 'openalex', label: 'openalex' },
                    { value: 'arxiv', label: 'arxiv' },
                    { value: 'semanticscholar', label: 'semanticscholar' },
                  ], function (value) { saveConfig({ searchAcademicProvider: value }) }, 140), t('settings.searchAcademicProviderHint')),
                  row(t('settings.searchGithubType'), select(config.searchGithubType || 'repos', [
                    { value: 'repos', label: 'repos' },
                    { value: 'issues', label: 'issues' },
                    { value: 'code', label: 'code（需 token）' },
                    { value: 'users', label: 'users' },
                  ], function (value) { saveConfig({ searchGithubType: value }) }, 120)),
                  row(t('settings.searchLimit'), input(String(config.searchLimit || 10), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 100) saveConfig({ searchLimit: Math.floor(parsed) })
                  }, { width: 70 })),
                  row(t('settings.searchTimeoutMs'), input(String(config.searchTimeoutMs || 20000), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ searchTimeoutMs: Math.floor(parsed) })
                  }, { width: 90 })),
                  searchKeyRow(t('settings.searchGithubKey'), 'githubToken'),
                  searchKeyRow(t('settings.searchBraveKey'), 'braveSearchKey'),
                  searchKeyRow(t('settings.searchSemanticScholarKey'), 'semanticScholarKey'),
                  searchKeyRow(t('settings.searchOpenAlexKey'), 'openAlexKey'),
                  h(
                    'div',
                    { style: { fontSize: 11, color: C.sub, margin: '6px 0 2px' } },
                    t('settings.searchKeyHint'),
                  ),
                  __pdshSectionMark(t('settings.groupPrompt'), t('settings.groupPrompt')),
                  textarea(promptText, function (value) { setPromptText(value) }, { rows: 5, placeholder: t('settings.customPromptHint') }),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0 2px', flexWrap: 'wrap' } },
                    button(t('settings.customPromptSave'), savePromptText),
                    h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.customPromptHint')),
                  ),
                  __pdshSectionMark(t('settings.groupModel'), t('settings.groupModel')),
                  row(t('settings.mode'), input(String(config.mode || ''), function (value) {
                    saveConfig({ mode: String(value || '').trim() })
                  }, { width: 160 }), t('settings.modeHint').replace('{list}', promptModes.length ? promptModes.join(' / ') : t('settings.promptNone'))),
                  row(t('settings.temperature'), input(String(config.modelTemperature === '' ? '' : (config.modelTemperature ?? '')), function (value) {
                    if (value === '') { saveConfig({ modelTemperature: '' }); return }
                    var parsed = Number(value)
                    if (Number.isFinite(parsed)) saveConfig({ modelTemperature: parsed })
                  }, { width: 90 }), t('settings.modelParamsHint')),
                  row(t('settings.topP'), input(String(config.modelTopP === '' ? '' : (config.modelTopP ?? '')), function (value) {
                    if (value === '') { saveConfig({ modelTopP: '' }); return }
                    var parsed = Number(value)
                    if (Number.isFinite(parsed)) saveConfig({ modelTopP: parsed })
                  }, { width: 90 })),
                  row(t('settings.maxTokens'), input(String(config.modelMaxTokens || 0), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 0) saveConfig({ modelMaxTokens: Math.floor(parsed) })
                  }, { width: 100 })),
                  row(t('settings.effort'), input(String(config.modelReasoningEffort || ''), function (value) {
                    saveConfig({ modelReasoningEffort: String(value || '').trim() })
                  }, { width: 120 })),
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
                  row(t('settings.autoCloseTask'), toggle(config.autoCloseTask !== false, function (value) {
                    saveConfig({ autoCloseTask: value })
                  }), t('settings.autoCloseTaskHint')),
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
                  __pdshSectionMark(t('settings.groupRetry'), t('settings.groupRetry')),
                  row(t('settings.retryEnabled'), toggle(retryCfg.enabled !== false, function (value) {
                    saveRetry({ enabled: value })
                  }), t('settings.retryEnabledHint')),
                  row(t('settings.retryAttempts'), input(String(retryCfg.maxAttempts === undefined ? 3 : retryCfg.maxAttempts), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 0) saveRetry({ maxAttempts: parsed })
                  }, { width: 80 }), t('settings.retryAttemptsHint')),
                  row(t('settings.retryInitial'), input(String(retryCfg.initialDelayMs === undefined ? 3000 : retryCfg.initialDelayMs), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 0) saveRetry({ initialDelayMs: parsed })
                  }, { width: 90 }), t('settings.retryDelayHint')),
                  row(t('settings.retryMax'), input(String(retryCfg.maxDelayMs === undefined ? 60000 : retryCfg.maxDelayMs), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 0) saveRetry({ maxDelayMs: parsed })
                  }, { width: 90 })),
                  row(t('settings.retryBudget'), input(String(Math.round((retryCfg.maxTotalMs === undefined ? 7200000 : retryCfg.maxTotalMs) / 60000)), function (value) {
                    var minutes = Number(value)
                    if (Number.isFinite(minutes) && minutes >= 0) saveRetry({ maxTotalMs: Math.round(minutes * 60000) })
                  }, { width: 80 }), t('settings.retryBudgetHint')),
                  row(
                    t('settings.retryStats'),
                    h('span', { style: { fontSize: 11, color: C.sub } },
                      (retryInfo.takeovers || 0) + ' ' + t('settings.retryTakeovers') + ' · ' +
                      (retryInfo.deadEnds || 0) + ' ' + t('settings.retryDeadEnds') + ' · ' +
                      (retryInfo.exhausted || 0) + ' ' + t('settings.retryExhausted')),
                  ),
                  __pdshSectionMark(t('settings.groupBackup'), t('settings.groupBackup')),
                  row(t('settings.backupDir'), input(String(config.backupDir || '.pdsh/backups'), function (value) {
                    saveConfig({ backupDir: String(value || '').trim() || '.pdsh/backups' })
                  }, { width: 260, placeholder: '.pdsh/backups 或 D:/backups/pdsh' }), t('settings.backupDirHint')),
                  row(t('settings.backupNow'), h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                    button(t('settings.backupExport'), function () { exportBackupNow(false) }),
                    button(t('settings.backupExportWithPlugins'), function () { exportBackupNow(true) })), t('settings.backupHint')),
                  row(t('settings.backupPrune'), h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                    button(t('settings.backupPruneScan'), function () { pruneOrphans(false) }),
                    button(t('settings.backupPruneApply'), function () {
                      if (window.confirm(t('settings.backupPruneConfirm'))) pruneOrphans(true)
                    }, { danger: true })), t('settings.backupPruneHint')),
                  pluginList.length
                    ? row(
                        t('settings.backupPlugins'),
                        h('div', { style: { maxHeight: 170, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 3, minWidth: 280 } },
                          h('div', { style: { display: 'flex', gap: 6, marginBottom: 2 } },
                            button(t('settings.backupPickAll'), function () {
                              var next = {}
                              pluginList.forEach(function (item) { next[item.profile + ':' + item.name] = true })
                              setPicked(next)
                              persistPicked(next)
                            }),
                            button(t('settings.backupPickNone'), function () {
                              var next = {}
                              pluginList.forEach(function (item) { next[item.profile + ':' + item.name] = false })
                              setPicked(next)
                              persistPicked(next)
                            })),
                          pluginList.map(function (item) {
                            var key = item.profile + ':' + item.name
                            return h('label', { key: key, style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 11, color: C.text } },
                              h('input', {
                                type: 'checkbox',
                                checked: picked[key] !== false,
                                onChange: function (event) {
                                  var value = event.target.checked
                                  setPicked(function (prev) {
                                    var next = Object.assign({}, prev)
                                    next[key] = value
                                    persistPicked(next)
                                    return next
                                  })
                                },
                              }),
                              item.name + '@' + item.version)
                          })),
                        t('settings.backupPluginsHint'),
                      )
                    : null,
                  backups.length
                    ? h('div', null, backups.slice(0, 5).map(function (item) {
                        return row(
                          item.createdAt ? new Date(item.createdAt).toLocaleString() : item.relative,
                          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                            button(t('settings.backupCheck'), function () { restoreFromBackup(item.file, false) }),
                            button(t('settings.backupRestore'), function () {
                              if (window.confirm(t('settings.backupConfirm'))) restoreFromBackup(item.file, true)
                            }, { danger: true })),
                          (item.counts ? (item.counts.nodes || 0) + ' ' + t('settings.backupNodes') + ' · ' : '') + Math.max(1, Math.round((item.bytes || 0) / 1024)) + 'KB' + (item.pluginCode ? ' · +' + item.pluginCode + ' ' + t('settings.backupPluginsShort') : ''),
                        )
                      }))
                    : row(t('settings.backupEmpty'), null, null),
                  __pdshSectionMark(t('settings.groupExtras'), t('settings.groupExtras')),
                  h(
                    'div',
                    { style: { margin: '4px 0 10px', padding: '8px 12px', borderLeft: '2px solid ' + C.accent, background: C.layer, borderRadius: 4 } },
                    h('div', { style: { fontSize: 12, fontStyle: 'italic', color: C.text } }, t('settings.extrasQuote')),
                    h('div', { style: { fontSize: 11, color: C.sub, marginTop: 2 } }, t('settings.extrasQuoteFrom')),
                  ),
                  row(t('settings.craftXqc'), toggle(config.craftXqc !== false, function (value) {
                    saveConfig({ craftXqc: value })
                  }), t('settings.craftXqcHint')),
                  row(t('settings.craftPoteto'), toggle(config.craftPoteto !== false, function (value) {
                    saveConfig({ craftPoteto: value })
                  }), t('settings.craftPotetoHint')),
                  row(t('settings.craftBudget'), input(String(config.craftCapTokens || 2400), function (value) {
                    var parsed = Number(value)
                    if (Number.isFinite(parsed) && parsed >= 200) saveConfig({ craftCapTokens: Math.floor(parsed) })
                  }, { width: 90 }), t('settings.craftBudgetHint')),
                  // 网络漫游：独立可折叠子分组，默认收起（只占一行，标题带状态摘要）。
                  h(Fold, {
                    title: t('settings.groupRoam'),
                    summary: pdshRoamSummary(data && data.roam),
                    defaultOpen: false,
                  }, [
                    row(t('settings.roamEnabled'), toggle(config.roamEnabled === true, function (value) {
                      saveConfig({ roamEnabled: value })
                    }), t('settings.roamEnabledHint')),
                    row(t('settings.roamSeeds'), h(
                      'div',
                      { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                      h('input', {
                        value: roamSeedsDraft,
                        placeholder: t('settings.roamSeedsPlaceholder'),
                        onChange: function (event) { setRoamSeedsDraft(event.target.value) },
                        onKeyDown: function (event) {
                          if (event.key === 'Enter') saveConfig({ roamSeeds: String(roamSeedsDraft || '') })
                        },
                        style: {
                          width: 200, height: 28, fontSize: 12, padding: '0 9px', borderRadius: 7,
                          border: '1px solid ' + C.line, background: C.bg, color: C.text, boxSizing: 'border-box',
                        },
                      }),
                      button(t('settings.roamSeedsSave'), function () {
                        saveConfig({ roamSeeds: String(roamSeedsDraft || '') })
                      }),
                    ), t('settings.roamSeedsHint')),
                    row(t('settings.roamPace'), h(
                      'div',
                      { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.roamIntervalShort')),
                      numberInput(String(Math.round(Number(config.roamIntervalMs || 1800000) / 60000)), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ roamIntervalMs: Math.floor(parsed) * 60000 })
                      }, { width: 64 }),
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.roamSeedsPerRoundShort')),
                      numberInput(String(config.roamSeedsPerRound === undefined ? 3 : config.roamSeedsPerRound), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ roamSeedsPerRound: Math.floor(parsed) })
                      }, { width: 56 }),
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.roamFetchDepthShort')),
                      numberInput(String(config.roamFetchDepth === undefined ? 3 : config.roamFetchDepth), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 0) saveConfig({ roamFetchDepth: Math.floor(parsed) })
                      }, { width: 56 }),
                    ), t('settings.roamPaceHint')),
                    row(t('settings.roamBudget'), h(
                      'div',
                      { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.roamRequestsShort')),
                      numberInput(String(config.roamRequestsPerDay === undefined ? 40 : config.roamRequestsPerDay), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ roamRequestsPerDay: Math.floor(parsed) })
                      }, { width: 64 }),
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.roamBytesShort')),
                      numberInput(String(Math.round(Number(config.roamBytesPerDay === undefined ? 2097152 : config.roamBytesPerDay) / 1048576 * 10) / 10), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 0.05) saveConfig({ roamBytesPerDay: Math.round(parsed * 1048576) })
                      }, { width: 72 }),
                      h('span', { style: { fontSize: 11, color: C.sub } }, 'MB'),
                    ), t('settings.roamBudgetHint')),
                    row(t('settings.roamGate'), h(
                      'div',
                      { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.roamMinScoreShort')),
                      numberInput(String(config.roamMinScore === undefined ? 0.5 : config.roamMinScore), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) saveConfig({ roamMinScore: parsed })
                      }, { width: 64 }),
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.roamMinBodyShort')),
                      numberInput(String(config.roamMinBodyChars === undefined ? 300 : config.roamMinBodyChars), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 0) saveConfig({ roamMinBodyChars: Math.floor(parsed) })
                      }, { width: 64 }),
                    ), t('settings.roamGateHint')),
                    row(t('settings.roamDeep'), h(
                      'div',
                      { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
                      toggle(config.roamDeepEnabled === true, function (value) {
                        saveConfig({ roamDeepEnabled: value })
                      }),
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.roamDeepBudgetShort')),
                      numberInput(String(config.roamDeepBudgetPerDay === undefined ? 3 : config.roamDeepBudgetPerDay), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 0) saveConfig({ roamDeepBudgetPerDay: Math.floor(parsed) })
                      }, { width: 56 }),
                    ), t('settings.roamDeepCompactHint')),
                    row(t('settings.roamStatus'), h(
                      'div',
                      { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                      button(t('settings.roamRunNow'), function () {
                        if (!root) return
                        setNotice('')
                        apiPost('roam.run', { root: root }).then(function (result) {
                          if (result && result.ok) {
                            setNotice(result.skipped ? t('settings.roamSkipped') + ': ' + (result.reason || '') : t('settings.roamRan'))
                            load()
                          } else {
                            setNotice(t('settings.saveFailed') + ': ' + failureText(result))
                          }
                        }, function (error) {
                          setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
                        })
                      }, { disabled: config.roamEnabled !== true || !root }),
                      button(t('settings.roamDeepNow'), function () {
                        if (!root) return
                        setNotice('')
                        apiPost('roam.deep', { root: root }).then(function (result) {
                          if (result && result.ok) {
                            setNotice(t('settings.roamDeepSent') + ' ' + String((result.sent || []).length))
                            load()
                          } else {
                            setNotice(t('settings.roamDeepFailed') + ': ' + failureText(result))
                          }
                        }, function (error) {
                          setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
                        })
                      }, { disabled: config.roamDeepEnabled !== true || !root }),
                    ), pdshRoamLine(data && data.roam)),

                  ]),
                  // 自动回归与预算：附加功能内部的第二个默认收起子分组。
                  h(Fold, {
                    title: t('settings.groupAuto'),
                    summary: pdshAutoStatusLine(data, t),
                    defaultOpen: false,
                  }, [
                    row(t('settings.autoRegEnabled'), toggle(config.regressionEnabled === true, function (value) {
                      saveConfig({ regressionEnabled: value })
                    }), t('settings.autoRegEnabledHint')),
                    row(t('settings.autoRegCommand'), input(String(config.regressionCommand || ''), function (value) {
                      saveConfig({ regressionCommand: String(value || '').trim() })
                    }, { width: 200, placeholder: 'npm test' }), t('settings.autoRegCommandHint')),
                    row(t('settings.autoRegMaxRounds'), numberInput(String(config.regressionMaxRounds === undefined ? 8 : config.regressionMaxRounds), function (value) {
                      var parsed = Number(value)
                      if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ regressionMaxRounds: Math.floor(parsed) })
                    }, { width: 80 })),
                    row(t('settings.autoRegConsecutiveGreen'), numberInput(String(config.regressionConsecutiveGreen === undefined ? 2 : config.regressionConsecutiveGreen), function (value) {
                      var parsed = Number(value)
                      if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ regressionConsecutiveGreen: Math.floor(parsed) })
                    }, { width: 80 })),
                    row(t('settings.autoRegNoProgressRounds'), numberInput(String(config.regressionNoProgressRounds === undefined ? 3 : config.regressionNoProgressRounds), function (value) {
                      var parsed = Number(value)
                      if (Number.isFinite(parsed) && parsed >= 1) saveConfig({ regressionNoProgressRounds: Math.floor(parsed) })
                    }, { width: 80 }), t('settings.autoRegNumbersHint')),
                    row(t('settings.autoBudgetLimits'), h(
                      'div',
                      { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.autoBudgetTokens')),
                      numberInput(String(config.budgetMaxTokens === undefined ? 0 : config.budgetMaxTokens), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 0) saveConfig({ budgetMaxTokens: Math.floor(parsed) })
                      }, { width: 84 }),
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.autoBudgetCallsShort')),
                      numberInput(String(config.budgetMaxCalls === undefined ? 0 : config.budgetMaxCalls), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 0) saveConfig({ budgetMaxCalls: Math.floor(parsed) })
                      }, { width: 72 }),
                      h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.autoBudgetYuanShort')),
                      numberInput(String(config.budgetMaxYuan === undefined ? 0 : config.budgetMaxYuan), function (value) {
                        var parsed = Number(value)
                        if (Number.isFinite(parsed) && parsed >= 0) saveConfig({ budgetMaxYuan: parsed })
                      }, { width: 72 }),
                    ), t('settings.autoBudgetHint')),
                    row(t('settings.autoDigestEnabled'), toggle(config.digestEnabled === true, function (value) {
                      saveConfig({ digestEnabled: value })
                    }), t('settings.autoDigestEnabledHint')),
                    row(t('settings.autoDigestInterval'), numberInput(String(Math.round(Number(config.digestIntervalMs === undefined ? 86400000 : config.digestIntervalMs) / 60000)), function (value) {
                      var minutes = Number(value)
                      if (Number.isFinite(minutes) && minutes >= 1) saveConfig({ digestIntervalMs: Math.floor(minutes) * 60000 })
                    }, { width: 80 }), t('settings.autoDigestHint')),
                    row(t('settings.autoRunbookEnabled'), toggle(config.runbookEnabled === true, function (value) {
                      saveConfig({ runbookEnabled: value })
                    }), t('settings.autoRunbookEnabledHint')),
                    row(t('settings.autoStatus'), h('span', { style: { fontSize: 11, color: C.sub } }, pdshAutoStatusLine(data, t)), t('settings.autoStatusHint')),
                  ]),
                  // 强制使用会议室：附加功能内部的第三个默认收起子分组。
                  h(Fold, {
                    title: t('settings.groupMeetingEnforce'),
                    summary: config.meetingEnforce === true ? t('settings.meetingEnforceOn') : t('settings.meetingEnforceOff'),
                    defaultOpen: false,
                  }, [
                    row(t('settings.meetingEnforce'), toggle(config.meetingEnforce === true, function (value) {
                      saveConfig({ meetingEnforce: value })
                    }), t('settings.meetingEnforceHint')),
                  ]),
              ] : null,
            // 能力增强：结构化 UI 制作与验证（默认关，默认不截图）。
            __pdshSectionMark(t('settings.groupEnhance'), t('settings.groupEnhance')),
            row(t('settings.uiStudioEnabled'), toggle(config.uiStudioEnabled === true, function (value) {
              saveConfig({ uiStudioEnabled: value })
            }), t('settings.uiStudioEnabledHint')),
            row(t('settings.uiStudioDom'), toggle(config.uiStudioDom === true, function (value) {
              saveConfig({ uiStudioDom: value })
            }), t('settings.uiStudioDomHint')),
            row(t('settings.uiStudioAesthetic'), toggle(config.uiStudioAesthetic !== false, function (value) {
              saveConfig({ uiStudioAesthetic: value })
            }), t('settings.uiStudioAestheticHint')),
            row(t('settings.uiStudioRuntime'), toggle(config.uiStudioRuntime === true, function (value) {
              saveConfig({ uiStudioRuntime: value })
            }), t('settings.uiStudioRuntimeHint') + ' ' + pdshUiRuntimeLine(data)),
            // 桌面更新是这台机器的事，不是某个项目的事：没有项目根也照样能切。
            __pdshSectionMark('desktop', t('settings.section.desktop')),
            updateInfo && updateInfo.found
                  ? row(
                      t('settings.updateGuard'),
                      toggle(Boolean(updateInfo.blocked), function (next) {
                        apiPost('update.guard', { action: next ? 'block' : 'restore' }).then(
                          function (result) {
                            if (!result || result.ok !== true) {
                              setNotice(t('settings.saveFailed') + ': ' + failureText(result))
                              return
                            }
                            setNotice(result.note || '')
                            apiGet('update.guard').then(function (payload) {
                              if (payload && payload.ok) setUpdateInfo(payload.status || null)
                            }, function () {})
                          },
                          function (error) {
                            setNotice(t('settings.saveFailed') + ': ' + (error && error.message ? error.message : String(error)))
                          },
                        )
                      }),
                      t('settings.updateGuardHint') + ' ' + (updateInfo.blocked ? t('settings.updateBlocked') : t('settings.updateOpen')),
                    )
                  : row(t('settings.updateGuard'), h('span', { style: { fontSize: 11, color: C.sub } }, t('settings.updateNotFound')), t('settings.updateGuardHint')),
          ]

          if (typeof window !== 'undefined') window.__pdshSettingsContent = content
          var blocks = pdshSectionBlocks(content)
          if (typeof window !== 'undefined') window.__pdshSectionMarks = function () { return blocks.map(function (b) { return { __pdshSection: { id: b.id, title: b.title } } }) }
          var chosen = blocks.some(function (block) { return block.id === activeSection }) ? activeSection : 'overview'
          var activeBlock = blocks.filter(function (block) { return block.id === chosen })[0] || blocks[0]
          function navButton(block) {
            var on = block.id === chosen
            return h(
              'button',
              {
                key: block.id,
                type: 'button',
                'aria-current': on ? 'true' : undefined,
                onClick: function () { setActiveSection(block.id) },
                style: {
                  flex: 'none',
                  textAlign: 'center',
                  padding: '7px 10px',
                  borderRadius: 7,
                  border: 'none',
                  background: on ? C.layer : 'transparent',
                  color: on ? C.accent : C.sub,
                  fontWeight: on ? 600 : 400,
                  fontSize: 12,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                },
              },
              block.title || t('settings.section.overview'),
            )
          }
          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', color: C.text, width: '100%', minWidth: 0 } },
            h(
              'nav',
              {
                'aria-label': t('settings.title'),
                style: {
                  borderBottom: '1px solid ' + C.line,
                  paddingBottom: 8,
                  marginBottom: 4,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  flexWrap: 'wrap',
                },
              },
              blocks.map(navButton),
              h('span', { style: { flex: 1, minWidth: 0 } }),
              notice
                ? h('span', { style: { fontSize: 11, color: C.sub, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, notice)
                : null,
            ),
            h(
              'div',
              { style: { flex: 1, minWidth: 0, padding: '4px 0 12px' } },
              activeBlock ? activeBlock.items : null,
            ),
          )
        }

        /**
         * 会议室（只读）：会议列表 + 一场的发言时间线、决议、行动项。
         *
         * 第一期面板只读——开会与收敛都在工具面（pdsh_meeting），面板让它可读、可回看，
         * 而不是再造一条写路径。
         */
        function MeetingView(props) {
          var sessionId = props && props.sessionId
          var rootState = React.useState('')
          var root = rootState[0]
          var setRoot = rootState[1]
          var meetingsState = React.useState([])
          var meetings = meetingsState[0]
          var setMeetings = meetingsState[1]
          var idState = React.useState('')
          var meetingId = idState[0]
          var setMeetingId = idState[1]
          var detailState = React.useState(null)
          var detail = detailState[0]
          var setDetail = detailState[1]
          var errorState = React.useState('')
          var error = errorState[0]
          var setError = errorState[1]
          var busyState = React.useState(false)
          var busy = busyState[0]
          var setBusy = busyState[1]

          function openOne(activeRoot, which) {
            if (!activeRoot || !which) return
            apiGet('meeting.get', { root: activeRoot, id: which }).then(
              function (payload) {
                if (payload && payload.ok) setDetail(payload.meeting)
              },
              function (failure) {
                setError(String((failure && failure.message) || failure))
              },
            )
          }

          function refresh() {
            setBusy(true)
            setError('')
            apiGet('state', { session: sessionId })
              .then(function (payload) {
                var activeRoot = (payload && payload.status && payload.status.root) || ''
                setRoot(activeRoot)
                if (!activeRoot) return null
                return apiGet('meeting.list', { root: activeRoot }).then(function (list) {
                  var rows = (list && list.meetings) || []
                  setMeetings(rows)
                  var pick = rows.length ? rows[0].id : ''
                  setMeetingId(pick)
                  setDetail(null)
                  if (pick) openOne(activeRoot, pick)
                })
              })
              .then(
                function () {
                  setBusy(false)
                },
                function (failure) {
                  setBusy(false)
                  setError(String((failure && failure.message) || failure))
                },
              )
          }

          React.useEffect(function () {
            refresh()
          }, [sessionId])

          function sectionTitle(text) {
            return h('div', { style: { fontSize: 11, color: C.sub, marginTop: 10 } }, text)
          }

          function renderRow(row) {
            var shape = pdshMeetingRow(row)
            var chosen = shape.id === meetingId
            return h(
              'div',
              {
                key: shape.id,
                onClick: function () {
                  setMeetingId(shape.id)
                  openOne(root, shape.id)
                },
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '7px 9px',
                  border: '1px solid ' + (chosen ? C.accent : C.line),
                  borderRadius: 6,
                  cursor: 'pointer',
                  minWidth: 0,
                },
              },
              h(
                'span',
                { style: { fontSize: 11, color: shape.status === 'closed' ? C.sub : C.accent, flex: 'none' } },
                shape.status === 'closed' ? t('meeting.closed') : t('meeting.open'),
              ),
              h('span', { title: shape.topic, style: pdshWrapStyle({ flex: 1, fontSize: 12, color: C.text }) }, shape.topic),
              h('span', { style: { fontSize: 10, color: C.sub, flex: 'none' } }, t('meeting.counts', { s: shape.statements, d: shape.decisions, a: shape.actions })),
            )
          }

          function renderDetail(meeting) {
            if (!meeting) return null
            var statements = meeting.statements || []
            var decisions = meeting.decisions || []
            var actions = meeting.actions || []
            var roster = meeting.roster || []
            return h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 6 } },
              h('div', { style: pdshWrapStyle({ fontSize: 13, color: C.text }) }, meeting.topic || t('meeting.topic')),
              meeting.agenda ? h('div', { style: pdshWrapStyle({ fontSize: 11, color: C.sub }) }, t('meeting.agenda') + '：' + meeting.agenda) : null,
              sectionTitle(t('meeting.roles')),
              h(
                'div',
                { style: { display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 4 } },
                roster.map(function (role) {
                  return h(
                    'span',
                    {
                      key: role.role,
                      style: { fontSize: 10, color: C.text, border: '1px solid ' + C.line, borderRadius: 10, padding: '1px 7px', flex: 'none' },
                    },
                    (role.label || role.role) + ' · ' + (role.mode === 'subagent' ? t('meeting.subagent') : t('meeting.selfplay')),
                  )
                }),
              ),
              sectionTitle(t('meeting.speeches')),
              statements.length
                ? statements.map(function (statement, index) {
                    return h(
                      'div',
                      { key: index, style: { marginTop: 6, minWidth: 0 } },
                      h('div', { style: { fontSize: 10, color: C.sub } }, '[' + statement.role + '] ' + (statement.label || statement.role) + ' · ' + String(statement.at || '').slice(5, 16)),
                      h('div', { style: pdshWrapStyle({ fontSize: 11, color: C.text, lineHeight: 1.55 }) }, statement.text || ''),
                    )
                  })
                : h('div', { style: { fontSize: 11, color: C.sub } }, t('meeting.nospeech')),
              sectionTitle(t('meeting.decisions')),
              decisions.length
                ? decisions.map(function (decision, index) {
                    return h('div', { key: index, style: pdshWrapStyle({ fontSize: 11, color: C.text }) }, '· ' + decision)
                  })
                : h('div', { style: { fontSize: 11, color: C.sub } }, t('meeting.nodecision')),
              sectionTitle(t('meeting.actions')),
              actions.length
                ? actions.map(function (action, index) {
                    return h(
                      'div',
                      { key: index, style: pdshWrapStyle({ fontSize: 11, color: C.text }) },
                      '[' + (action.done ? 'x' : ' ') + '] ' + (action.owner || '—') + ' · ' + (action.text || '') + (action.priority ? ' · ' + action.priority : ''),
                    )
                  })
                : h('div', { style: { fontSize: 11, color: C.sub } }, t('meeting.noaction')),
              meeting.summary ? sectionTitle(t('meeting.summary')) : null,
              meeting.summary ? h('div', { style: pdshWrapStyle({ fontSize: 11, color: C.text }) }, meeting.summary) : null,
            )
          }

          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' } },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '8px 12px',
                  borderBottom: '1px solid ' + C.line,
                  flexWrap: 'wrap',
                  minWidth: 0,
                },
              },
              h('span', { style: { fontSize: 12, color: C.text, flex: 'none' } }, t('meeting.title')),
              h('span', { style: { fontSize: 11, color: C.sub, flex: 'none' } }, t('meeting.total', { n: meetings.length })),
              h('span', { style: { flex: 1, minWidth: 0 } }),
              button(t('meeting.refresh'), refresh, { title: t('meeting.refresh'), disabled: busy }),
            ),
            error ? h('div', { style: pdshWrapStyle({ fontSize: 11, color: '#c0392b', padding: '6px 12px' }) }, t('meeting.error') + '：' + error) : null,
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: '8px 12px',
                  overflow: 'auto',
                  flex: 1,
                  minHeight: 0,
                },
              },
              meetings.length
                ? meetings.map(renderRow)
                : h('div', { style: pdshWrapStyle({ fontSize: 11, color: C.sub }) }, t('meeting.empty')),
              renderDetail(detail),
            ),
          )
        }

        /**
         * 工单（只读）：五列看板 + 点卡展开详情。
         *
         * 与会议室同一个理由：派单与流转都在工具面（pdsh_ticket），面板只让它可读、
         * 可回看，不造第二条写路径。列表接口一张请求就带回 board 与 tickets，所以
         * 首屏只请求一次；点卡时再单独取这一张的详情。
         */
        function TicketView(props) {
          var sessionId = props && props.sessionId
          var rootState = React.useState('')
          var root = rootState[0]
          var setRoot = rootState[1]
          var ticketsState = React.useState([])
          var tickets = ticketsState[0]
          var setTickets = ticketsState[1]
          var boardState = React.useState([])
          var board = boardState[0]
          var setBoard = boardState[1]
          var pickedState = React.useState('')
          var picked = pickedState[0]
          var setPicked = pickedState[1]
          var detailState = React.useState(null)
          var detail = detailState[0]
          var setDetail = detailState[1]
          var errorState = React.useState('')
          var error = errorState[0]
          var setError = errorState[1]
          var busyState = React.useState(false)
          var busy = busyState[0]
          var setBusy = busyState[1]

          function openOne(activeRoot, id) {
            if (!activeRoot || !id) return
            apiGet('ticket.get', { root: activeRoot, id: id }).then(
              function (payload) {
                if (payload && payload.ok) setDetail(payload.ticket)
                else setError(String((payload && payload.error) || t('ticket.error')))
              },
              function (failure) {
                setError(String((failure && failure.message) || failure))
              },
            )
          }

          function refresh() {
            setBusy(true)
            setError('')
            apiGet('state', { session: sessionId })
              .then(function (payload) {
                var activeRoot = (payload && payload.status && payload.status.root) || ''
                setRoot(activeRoot)
                if (!activeRoot) {
                  setTickets([])
                  setBoard(pdshTicketBoard({}))
                  setPicked('')
                  setDetail(null)
                  return null
                }
                return apiGet('ticket.list', { root: activeRoot }).then(function (list) {
                  setTickets((list && list.tickets) || [])
                  setBoard(pdshTicketBoard(list))
                  setPicked('')
                  setDetail(null)
                })
              })
              .then(
                function () {
                  setBusy(false)
                },
                function (failure) {
                  setBusy(false)
                  setError(String((failure && failure.message) || failure))
                },
              )
          }

          React.useEffect(function () {
            refresh()
          }, [sessionId])

          function renderCard(ticket) {
            var card = pdshTicketCard(ticket)
            var chosen = card.id === picked
            return h(
              'div',
              {
                key: card.id,
                title: card.title,
                onClick: function () {
                  setPicked(card.id)
                  openOne(root, card.id)
                },
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  padding: '7px 8px',
                  border: '1px solid ' + (chosen ? C.accent : C.line),
                  borderRadius: 6,
                  cursor: 'pointer',
                  minWidth: 0,
                },
              },
              h(
                'div',
                { title: card.title, style: pdshWrapStyle(Object.assign({ fontSize: 12, color: C.text }, pdshClampStyle(2))) },
                '[' + card.priority + '] ' + card.title,
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                h('span', { style: { fontSize: 10, color: C.sub, flex: 'none' } }, t('ticket.owner') + '：' + (card.owner || '—')),
                h('span', { style: { flex: 1, minWidth: 0 } }),
                h('span', { style: { fontSize: 10, color: C.sub, flex: 'none' } }, String(card.updatedAt || '').slice(5, 16)),
              ),
            )
          }

          function renderColumn(column) {
            return h(
              'div',
              {
                key: column.status,
                style: {
                  width: '100%',
                  minWidth: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  border: '1px solid ' + C.line,
                  borderRadius: 6,
                  padding: '7px 9px',
                },
              },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '2px 2px 4px',
                    borderBottom: '1px solid ' + C.line,
                    minWidth: 0,
                  },
                },
                h('span', { style: { fontSize: 11, color: C.text, flex: 'none' } }, t(pdshTicketStatusKey(column.status))),
                h('span', { style: { fontSize: 10, color: C.sub, flex: 'none' } }, String(column.tickets.length)),
              ),
              column.tickets.length
                ? column.tickets.map(renderCard)
                : h('div', { style: { fontSize: 10, color: C.sub } }, t('ticket.columnEmpty')),
            )
          }

          function field(label, value) {
            return h(
              'div',
              { style: { display: 'flex', gap: 8, minWidth: 0, fontSize: 11 } },
              h('span', { style: { color: C.sub, flex: 'none', width: 64 } }, label),
              h('span', { style: pdshWrapStyle({ color: C.text, flex: 1 }) }, value || '—'),
            )
          }

          function renderDetail(ticket) {
            if (!ticket) return null
            var card = pdshTicketCard(ticket)
            return h(
              'div',
              {
                style: {
                  border: '1px solid ' + C.line,
                  borderRadius: 6,
                  padding: '8px 9px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  minWidth: 0,
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                h('span', { style: { fontSize: 12, color: C.accent, flex: 'none' } }, card.id || '—'),
                h('span', { title: card.title, style: pdshWrapStyle({ flex: 1, fontSize: 12, color: C.text }) }, card.title),
              ),
              field(t('ticket.status'), t(pdshTicketStatusKey(card.status))),
              field(t('ticket.owner'), card.owner),
              field(t('ticket.priority'), card.priority),
              field(t('ticket.source'), card.source),
              field(t('ticket.createdAt'), card.createdAt),
              field(t('ticket.updatedAt'), card.updatedAt),
              h('div', { style: { fontSize: 11, color: C.sub, marginTop: 6 } }, t('ticket.notes')),
              card.notes.length
                ? card.notes.map(function (note, index) {
                    return h(
                      'div',
                      { key: index, style: { minWidth: 0 } },
                      h('div', { style: { fontSize: 10, color: C.sub } }, String(note.at || '').slice(0, 16)),
                      h('div', { style: pdshWrapStyle({ fontSize: 11, color: C.text, lineHeight: 1.55 }) }, note.text),
                    )
                  })
                : h('div', { style: { fontSize: 11, color: C.sub } }, t('ticket.noNotes')),
            )
          }

          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' } },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '8px 12px',
                  borderBottom: '1px solid ' + C.line,
                  flexWrap: 'wrap',
                  minWidth: 0,
                },
              },
              h('span', { style: { fontSize: 12, color: C.text, flex: 'none' } }, t('ticket.title')),
              h('span', { style: { fontSize: 11, color: C.sub, flex: 'none' } }, t('ticket.total', { n: tickets.length })),
              h('span', { style: { flex: 1, minWidth: 0 } }),
              button(t('ticket.refresh'), refresh, { title: t('ticket.refresh'), disabled: busy }),
            ),
            error
              ? h('div', { style: pdshWrapStyle({ fontSize: 11, color: '#c0392b', padding: '6px 12px' }) }, t('ticket.error') + '：' + error)
              : null,
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: '8px 12px',
                  overflow: 'auto',
                  flex: 1,
                  minHeight: 0,
                },
              },
              tickets.length ? null : h('div', { style: pdshWrapStyle({ fontSize: 11, color: C.sub }) }, t('ticket.empty')),
              h(
                'div',
                {
                  style: {
                    // 侧栏只有一两百像素宽：五列横排会立刻变成横向滚动，所以列是
                    // 纵向堆叠的五段——一屏读完，不靠拖。
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    minWidth: 0,
                  },
                },
                board.map(renderColumn),
              ),
              renderDetail(detail),
            ),
          )
        }

        /**
         * 侧栏那个「PowerDSH」面板：看板、会议室与工单是同一页里的三个视图。
         *
         * 一个标签、多个视图，而不是多个标签：这几块看的是同一个项目的同一份产物
         * （记忆节点、会议记录与工单），分开挂会让人在几页之间来回切换。
         */

        function PowerdshPanel(props) {
          var paneState = React.useState('board')
          var pane = paneState[0]
          var setPane = paneState[1]
          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' } },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '8px 12px',
                  borderBottom: '1px solid ' + C.line,
                  flexWrap: 'wrap',
                  minWidth: 0,
                },
              },
              button(t('panel.board'), function () {
                setPane('board')
              }, { primary: pane === 'board', title: t('panel.board') }),
              button(t('panel.meetings'), function () {
                setPane('meetings')
              }, { primary: pane === 'meetings', title: t('panel.meetings') }),
              button(t('panel.tickets'), function () {
                setPane('tickets')
              }, { primary: pane === 'tickets', title: t('panel.tickets') }),
            ),
            h(
              'div',
              { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', minWidth: 0 } },
              pane === 'tickets'
                ? h(TicketView, { sessionId: props && props.sessionId })
                : pane === 'meetings'
                  ? h(MeetingView, { sessionId: props && props.sessionId })
                  : h(MemoryBoard, props || {}),
            ),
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
            PowerdshPanel,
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

        // 待拍板卡常驻输入框上方，取代会话里列 A/B/C 让你敲键盘。
        ctx.slots.inject('conversation.input.overlay', function () {
          return ctx.slots.register(
            {
              name: 'conversation.input.overlay', id: 'powerdsh-issue', order: 3, locale: NS,
              inject: function (sessionId) { return { sessionId: sessionId } },
            },
            IssueOverlayCard,
          )
        })


        ctx.slots.inject('tool.call.toolview', function () {
          return ctx.slots.register({ name: 'tool.call.toolview', key: 'pdsh_issue', locale: NS }, IssueCard)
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

        // 提示音播放器：会话作用域，每会话一个，只拉本会话的事件。
        ctx.slots.inject('conversation.composer.dock', function () {
          return ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'powerdsh-sound',
              order: 902,
              locale: NS,
              inject: function (sessionId) { return { sessionId: sessionId } },
            },
            SoundPlayer,
          )
        })

        ctx.slots.inject('conversation.chat.assistant-actions', function () {
          return ctx.slots.register(
            {
              name: 'conversation.chat.assistant-actions',
              id: 'powerdsh-recall',
              order: 900,
              label: function () { return t('recall.do') },
              inject: function (sessionId) { return { sessionId: sessionId } },
            },
            AssistantRecallButton,
          )
        })

        ctx.effect(installUserRecallObserver, 'powerdsh: user recall observer')

        ctx.slots.inject('conversation.input.right', function () {
          return ctx.slots.register(
            {
              name: 'conversation.input.right',
              id: 'powerdsh-stop',
              order: 900,
              label: function () { return t('pause.title') },
            },
            StopButton,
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
