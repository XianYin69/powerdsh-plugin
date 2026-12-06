/**
 * PowerDSH web client: right-sidebar memory board, composer toggle, dock status,
 * settings section. Only theme tokens and the plugin's own HTTP surface are used.
 */
window.__ModuleLoader__.load({
  id: 'powerdsh',
  factory(require) {
    var React = require('react')
    var h = React.createElement
    var NS = 'powerdsh'

    var zh = {
      tab: { title: 'PowerDSH 记忆' },
      toggle: {
        on: 'PowerDSH 已开',
        off: 'PowerDSH 已关',
        hint: '开关本项目记忆的检索注入与每轮快照',
      },
      board: {
        title: '记忆看板',
        search: '检索记忆…',
        empty: '还没有记忆节点。跑完一个任务后会自动生成。',
        reindex: '重建索引',
        save: '保存',
        saved: '已保存',
        nodes: '节点',
        project: '项目',
        noProject: '尚未绑定任何项目。到「设置 → PowerDSH」指定项目根目录。',
        detail: '节点详情',
        back: '返回列表',
        health: '索引健康',
        healthOk: '一致',
        healthBad: '不一致',
      },
      settings: {
        title: 'PowerDSH',
        root: '项目根目录',
        rootHint: '必须是 git 仓库根。授权后会在该目录写入 .pdsh/ 并创建 PowerDSH 分支。',
        authorize: '授权为项目',
        autoCommit: '每轮结束自动提交到 PowerDSH',
        inject: '注入记忆目录到系统上下文',
        subagents: '子智能体也注入记忆',
        subagentsHint: '默认关闭：每一片的提示词已经足够窄，给子智能体再注入整份记忆目录是纯浪费。',
        cap: '注入上限（tokens）',
        autoContinue: '自动续推对话',
        autoContinueHint: '干净结束的一轮之后，如果任务还没收尾，就用一条紧凑指令把 agent 唤醒继续（受轮数上限约束）。',
        maxRounds: '单任务续推上限（轮）',
        projects: '已授权项目',
        ok: '已授权',
        refused: '被拒绝',
      },
      dock: {
        noProject: '未绑定项目',
        active: '任务进行中',
        idle: '空闲',
        off: '已关',
        open: '看板',
      },
      common: { refresh: '刷新', running: '处理中…' },
    }
    var en = {
      tab: { title: 'PowerDSH memory' },
      toggle: {
        on: 'PowerDSH on',
        off: 'PowerDSH off',
        hint: 'Toggle memory retrieval and turn snapshots for this project',
      },
      board: {
        title: 'Memory board',
        search: 'Search memory…',
        empty: 'No memory nodes yet. They appear after a task finishes.',
        reindex: 'Rebuild index',
        save: 'Save',
        saved: 'Saved',
        nodes: 'Nodes',
        project: 'Project',
        noProject: 'No project yet. Pick a root in Settings → PowerDSH.',
        detail: 'Node detail',
        back: 'Back to list',
        health: 'Index health',
        healthOk: 'consistent',
        healthBad: 'inconsistent',
      },
      settings: {
        title: 'PowerDSH',
        root: 'Project root',
        rootHint: 'Must be a git repository root. Authorizing writes .pdsh/ there and creates the PowerDSH branch.',
        authorize: 'Authorize project',
        autoCommit: 'Commit to PowerDSH at the end of each turn',
        inject: 'Inject the memory directory into the system context',
        subagents: 'Inject memory into subagents too',
        subagentsHint: 'Off by default: a slice prompt is already narrow, so handing every child the whole memory directory is pure waste.',
        cap: 'Injection cap (tokens)',
        autoContinue: 'Auto-continue the conversation',
        autoContinueHint: 'After a clean turn, if the task is still open, wake the agent with one compact directive (bounded by the round limit).',
        maxRounds: 'Auto-continue rounds per task',
        projects: 'Authorized projects',
        ok: 'Authorized',
        refused: 'Refused',
      },
      dock: {
        noProject: 'No project',
        active: 'Task running',
        idle: 'Idle',
        off: 'off',
        open: 'Board',
      },
      common: { refresh: 'Refresh', running: 'Working…' },
    }

    var t = function (key) {
      var value = key.split('.').reduce(function (acc, part) {
        return acc && acc[part] !== undefined ? acc[part] : undefined
      }, zh)
      return value !== undefined ? value : key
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
          t = function (key) {
            var value = bound(key)
            return value === undefined || value === null ? key : value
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
            setNotice(t('common.running'))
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
              button(t('common.refresh'), function () {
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
            h('span', null, '· ' + (git.branch || 'detached') + (dirty ? ' · ' + dirty + ' changed' : '')),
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
            rounds ? h('span', null, '· 续推 ' + rounds) : null,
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
          var busyRef = React.useRef(false)
          React.useEffect(function () {
            if (!sessionId) return undefined
            var disposed = false
            var timer = setInterval(function () {
              if (busyRef.current || disposed) return
              apiGet('state', { session: sessionId })
                .then(function (payload) {
                  if (disposed || busyRef.current) return
                  var next = payload && payload.continue
                  if (!next || !next.text) return
                  busyRef.current = true
                  try {
                    if (actions && typeof actions.setDraft === 'function') actions.setDraft(next.text)
                  } catch (error) {
                    /* draft path unavailable */
                  }
                  setTimeout(function () {
                    try {
                      if (actions && typeof actions.submit === 'function') actions.submit()
                    } catch (error) {
                      /* submit unavailable */
                    }
                    apiPost('continue.ack', { session: sessionId })
                      .catch(function () {})
                      .then(function () {
                        busyRef.current = false
                      })
                  }, 150)
                })
                .catch(function () {})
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
            setNotice(t('common.running'))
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

        ;['pdsh_project', 'pdsh_task_start', 'pdsh_task_done', 'pdsh_fanout', 'pdsh_memory_search'].forEach(function (tool) {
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
