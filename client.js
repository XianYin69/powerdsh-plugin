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
      'board.title': '记忆看板',
      'board.search': '检索记忆…',
      'board.empty': '还没有记忆节点。跑完一个任务后会自动生成。',
      'board.reindex': '重建索引',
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
      'settings.title': 'PowerDSH',
      'settings.root': '项目根目录',
      'settings.rootHint': '必须是 git 仓库根。授权后会在该目录写入 .pdsh/ 并创建 PowerDSH 分支。',
      'settings.authorize': '授权为项目',
      'settings.autoCommit': '每轮结束自动提交到 PowerDSH',
      'settings.inject': '注入记忆目录到系统上下文',
      'settings.subagents': '子智能体也注入记忆',
      'settings.subagentsHint': '默认关闭：每一片的提示词已经足够窄，给子智能体再注入整份记忆目录是纯浪费。',
      'settings.journal': '记录每轮对话原文',
      'settings.journalHint': '默认开启：每轮结束把这一轮的用户/助手正文追加到任务流水，任务收尾时随流水一起删除。',
      'settings.cap': '注入上限（tokens）',
      'settings.autoContinue': '自动续推对话',
      'settings.autoContinueHint': '干净结束的一轮之后，如果任务还没收尾，就用一条紧凑指令把 agent 唤醒继续（受轮数上限约束）。',
      'settings.maxRounds': '单任务续推上限（轮）',
      'settings.projects': '已授权项目',
      'settings.ok': '已授权',
      'settings.refused': '被拒绝',
      'settings.running': '处理中…',
      'dock.noProject': '未绑定项目',
      'dock.active': '任务进行中',
      'dock.idle': '空闲',
      'dock.off': '已关',
      'dock.open': '看板',
      'dock.changed': '{n} 个改动',
      'dock.rounds': '续推 {n}',
    }
    var en = {
      'tab.title': 'PowerDSH memory',
      'toggle.on': 'PowerDSH on',
      'toggle.off': 'PowerDSH off',
      'toggle.hint': 'Toggle memory retrieval and turn snapshots for this project',
      'board.title': 'Memory board',
      'board.search': 'Search memory…',
      'board.empty': 'No memory nodes yet. They appear after a task finishes.',
      'board.reindex': 'Rebuild index',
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
      'settings.title': 'PowerDSH',
      'settings.root': 'Project root',
      'settings.rootHint': 'Must be a git repository root. Authorizing writes .pdsh/ there and creates the PowerDSH branch.',
      'settings.authorize': 'Authorize project',
      'settings.autoCommit': 'Commit to PowerDSH at the end of each turn',
      'settings.inject': 'Inject the memory directory into the system context',
      'settings.subagents': 'Inject memory into subagents too',
      'settings.subagentsHint': 'Off by default: a slice prompt is already narrow, so handing every child the whole memory directory is pure waste.',
      'settings.journal': 'Record each turn of the dialogue',
      'settings.journalHint': 'On by default: every finished turn appends its user/assistant text to the task journal, which is deleted when the task closes.',
      'settings.cap': 'Injection cap (tokens)',
      'settings.autoContinue': 'Auto-continue the conversation',
      'settings.autoContinueHint': 'After a clean turn, if the task is still open, wake the agent with one compact directive (bounded by the round limit).',
      'settings.maxRounds': 'Auto-continue rounds per task',
      'settings.projects': 'Authorized projects',
      'settings.ok': 'Authorized',
      'settings.refused': 'Refused',
      'settings.running': 'Working…',
      'dock.noProject': 'No project',
      'dock.active': 'Task running',
      'dock.idle': 'Idle',
      'dock.off': 'off',
      'dock.open': 'Board',
      'dock.changed': '{n} changed',
      'dock.rounds': 'continued {n}',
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

        function openBoard(sessionId) {
          try {
            var right = ctx.get ? ctx.get('sidebarRight') : ctx.sidebarRight
            if (right && typeof right.openTab === 'function' && sessionId) {
              right.openTab({ sessionId: sessionId, kind: 'powerdsh', params: {}, revealIfOpened: true })
            }
          } catch {
            /* the tab is still reachable from the "+" guide */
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

        // ------------------------------------------------------------- board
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

          var root = data && data.status && data.status.root ? data.status.root : undefined

          var load = React.useCallback(function (nextQuery) {
            apiGet('state', { session: sessionId }).then(function (payload) {
              setData(payload)
              var activeRoot = payload && payload.status && payload.status.root
              if (!activeRoot) return
              apiGet('memory.list', { root: activeRoot, q: nextQuery || '', limit: 50 }).then(function (list) {
                setNodes((list && list.nodes) || [])
              })
            })
          }, [sessionId])

          React.useEffect(function () {
            load('')
          }, [load])

          function reindex() {
            if (!root) return
            setNotice(t('settings.running'))
            apiPost('memory.reindex', { root: root, force: false }).then(function (report) {
              setHealth(report)
              setNotice('')
              load(query)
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
              load(query)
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

          return h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', height: '100%', background: C.bg, color: C.text } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid ' + C.line, flexWrap: 'wrap' } },
              h('strong', { style: { fontSize: 12 } }, t('board.title')),
              chip(basename(root)),
              h('span', { style: { flex: 1 } }),
              input(query, function (value) {
                setQuery(value)
                load(value)
              }, { placeholder: t('board.search'), width: 150 }),
              button(t('board.reindex'), reindex),
              button(t('board.refresh'), function () {
                load(query)
              }),
            ),
            h(
              'div',
              { style: { fontSize: 11, color: C.sub, padding: '5px 12px', borderBottom: '1px solid ' + C.line, display: 'flex', gap: 12, flexWrap: 'wrap' } },
              h('span', null, t('board.nodes') + ': ' + nodes.length),
              health ? h('span', null, t('board.health') + ': ' + (health.stale ? t('board.healthBad') : t('board.healthOk'))) : null,
              notice ? h('span', { style: { color: C.accent } }, notice) : null,
            ),
            h(
              'div',
              { style: { flex: 1, minHeight: 0, overflow: 'auto' } },
              nodes.length === 0
                ? miss(t('board.empty'), '')
                : nodes.map(function (node) {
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
                  }),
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
          var rounds = data && data.auto ? data.auto.rounds : 0
          var pct = pressure && pressure.ratio ? Math.min(100, Math.round(pressure.ratio * 100)) : 0
          return h(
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
            rounds ? h('span', null, '· ' + t('dock.rounds', { n: rounds })) : null,
            h('span', { style: { flex: 1 } }),
            button(t('dock.open'), function () {
              openBoard(sessionId)
            }),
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
          var labels = {
            pdsh_project: '项目状态',
            pdsh_task_start: '开始任务',
            pdsh_task_done: '任务收尾',
            pdsh_fanout: '分片派发',
            pdsh_memory_search: '记忆检索',
            pdsh_memory_get: '记忆全文',
            pdsh_fetch: '网页抓取',
            pdsh_download: '下载文件',
            pdsh_journal_note: '任务流水',
          }
          var label = labels[name] || name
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
            function release() {
              inflight = false
            }
            var timer = setInterval(function () {
              if (disposed || inflight) return
              if (busyRef.current) return // user is editing: wait, do not steal the draft
              inflight = true
              apiGet('state', { session: sessionId })
                .then(function (payload) {
                  if (disposed) return release()
                  var next = payload && payload.continue
                  if (!next || !next.text) return release()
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
            }, 3000)
            return function () {
              disposed = true
              clearInterval(timer)
            }
          }, [sessionId, actions])
          return null
        }

        // -------------------------------------------------------- settings page
        function SettingsPage() {
          var state = React.useState(null)
          var data = state[0]
          var setData = state[1]
          var rootState = React.useState('')
          var rootInput = rootState[0]
          var setRootInput = rootState[1]
          var noticeState = React.useState('')
          var notice = noticeState[0]
          var setNotice = noticeState[1]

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

          function saveConfig(patch) {
            if (!root) return
            apiPost('config.save', Object.assign({ root: root }, patch)).then(function () {
              load()
            })
          }

          function authorize() {
            if (!rootInput) return
            setNotice(t('settings.running'))
            apiPost('authorize', { root: rootInput }).then(function (result) {
              setNotice(result && result.ok ? t('settings.ok') : t('settings.refused') + ': ' + JSON.stringify(result.issues || result.reason || ''))
              load()
            })
          }

          return h(
            'div',
            { style: { padding: '4px 2px', color: C.text, maxWidth: 720 } },
            h('h3', { style: { fontSize: 14, margin: '6px 0 10px' } }, t('settings.title')),
            row(
              t('settings.root'),
              h(
                'div',
                { style: { display: 'flex', gap: 8 } },
                input(rootInput, setRootInput, { placeholder: 'D:\\work\\my-project', width: 260 }),
                button(t('settings.authorize'), authorize, { primary: true }),
              ),
              t('settings.rootHint'),
            ),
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
                  row(
                    t('settings.cap'),
                    input(String(config.injectTokenCap || 2400), function (value) {
                      var parsed = Number(value)
                      if (Number.isFinite(parsed) && parsed >= 200) saveConfig({ injectTokenCap: parsed })
                    }, { width: 100 }),
                  ),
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
