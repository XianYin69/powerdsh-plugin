# 交接：还差一次重启才能验证的东西

> 写于 2026-12-07 19:10。当前运行的 host 进程加载的是**上一次重启时**的代码，
> 之后修复的几个 host 侧 bug 尚未生效。这里列清楚「哪些已经能用」「哪些要等重启」，
> 下次自然重启（或换机）时照单验收即可。

## 1. 已经能用的（现在这个进程里就是好的）

| 能力 | 怎么验证 |
|---|---|
| 授权 / 项目 / 状态 | `pdsh_project {action:'status'}` |
| 任务：worktree → 提交 → 合并 → 打标 → journal 删除 | `pdsh_task_start` → 改文件 → `pdsh_task_done` |
| 记忆：蒸馏、索引、BM25、注入目录 | 系统提示里那段 `## PowerDSH 项目记忆` |
| 对话落盘 | `.pdsh/journal/*.md`（注入块已剥离、同角色已合并、ad-hoc 只留最近 40 轮） |
| 自动续推（含免任务）、决策卡、提问暂停、插话重置 | dock 状态行 + 轮次用完的卡片 |
| 暂停/恢复续推 | `pdsh_project {action:'pause'| 'resume'}` |
| 导出 / 多项目切换 / 按任务分组 / 关系图 | 看板按钮（关系图尚未目测） |
| 回答卡片 | 回复里的 ` ```pdsh ` 代码块 → 卡片 |
| 自检 | `npm test`（198）、`npm run accept`（54）、`npm run bench`（5 项） |

## 2. 等重启才生效的（代码已提交、已单测）

| 提交 | 修的是什么 | 重启后怎么确认 |
|---|---|---|
| `efd42fb` | 自压替换消息的第三个参数应为 `{ surfaceOp: { op:'replace', … } }`；之前漏了外层键，真机报 *requires a surfaceOp marker* | `/pdsh/api?action=state` → `compact.selfReason` 不再是 `failed`；`compact.runs` +1 |
| `5d094c8` | `pdsh_project` 的 `pause/resume`（已在上一轮重启后可用） | 已生效 |
| `db7d7e5` | 自压保留尾部逐级放宽（24→12→1） | `compact.plan.retained` 不再恒为 24 |
| `47a22bb` | `compact.plan` 只读预演 | 已生效：`{nodes: 952, cut: 3762, fold: 928, retained: 24}` |

## 3. 重启后第一次压缩的观察点

1. 压力 ≥ 50% 的任一轮开始时，pre-step 会执行自压（`selfCompaction: true`）
2. 期望：`compact.runs: 1`、`compact.last.compaction.ok: true`、`compact.shadowedTokenCount` 有值，
   会话历史里出现一条 `（上下文已压缩，以下是此前对话的摘要）`
3. 若失败：`compact.selfDetail` 会给出下一层协议细节——照它改，**不要**重试到破坏历史
4. 成功之后，工具栏压力百分比应明显下降（折叠 928 个节点）

## 4. 尚未目测的 UI

- 看板「清单 / 关系图」切换 → 关系图（SVG 节点图）
- 回复里的 `pdsh` 卡片
- 看板顶部的「到线压缩不可用」红字（重启后应消失，因为改为自压）

## 5. 已知边界（不要当成 bug）

- 本 profile 的 `ctx.compaction` 永远不存在（profile patch 里的行解析不到 app 内置包），
  所以走的是 `selfCompaction` 自压路径
- 到线蒸馏只在**有活动任务**时有 journal 可蒸；无任务时 `distilled: 0` 是正常
- 自动续推当前处于 **paused**（会话级），要恢复：`pdsh_project {action:'resume'}`

## 6. 2026-12-07 20:00 追加：把「历史加载失败」连根拔了

### 事故

`session-733f9fc3` 打不开，报 *SessionFormatError: compaction/start does not match
the open turn*。根因不是 DSH 内核，是**本插件的自实现压缩**：`handleTurnEnd` 在
`turn/end` 之后调用 `maybeCompact`，把刚刚关闭的轮次号传进 `performCompaction`，
于是日志里出现 `compaction/start { turn: 42 }` —— 而此刻 DSH 的 openTurn 已是
`null`，加载器要求 `owner === openTurn`，整条会话被拒。

判别是「自实现」而不是平台后端：`compactionId` 形如 `c-<base36 时间戳>-<随机>`，
解码后与该事件的 `time` 逐位相等（即 `compaction.js` 的 `newId('c')`）。那条日志已
按帧修回（只把该 `compaction/start` 与同 id 的 `compaction/end` 的 `turn` 改成 `null`，
其余 2424 帧原始字节不动），原件备份在 `C:/Users/User/.dsh/session-backups/733f9fc3-2026-12-07T11-37-38-335Z/`。

### 三个修复

| 修的是什么 | 改在哪 | 回归测试 |
|---|---|---|
| 轮外压缩不再记录已关闭的轮次（否则下次打开就加载失败） | `host/compaction.js` 的 `ownerTurn` + `host/surface.js` 的 turn/end 调用点 | `self-compaction at turn end records turn: null, so the log stays loadable` |
| 看板显示的项目跟随会话所属工作区（不再固定 registry 第一个活项目） | `/state` 先用 `findAgent` + `resolveSessionRoot`，`explicit` 仍优先 | `a session living in another workspace is displayed as that workspace` |
| 面板写操作不再串项目：只报 session 不报 root 时，root 由会话所属工作区解析（显式 root 仍优先） | `createHandler` 顶部：`rawPick('root') ?? sessionRoot`，所有 `pick('root')` 的动作共享 | `a write that names only the session lands in the session project` |
| 自实现压缩真的能压了：summary 先写、checkpoint 带 `sourceEventSeqs`（DSH 官方后端的顺序与契约） | `host/compaction.js` 的写入块 | `the replacing checkpoint cites every shadowed node plus the start and summary` |
| 压缩失败不再冒充「已压过」：只有成功才清标记，失败下轮重试 | `host/surface.js` 的 `maybeCompact` 尾部 | `a failed self-compaction is retried on the next turn, not swallowed` |
| 切工作区后底栏跟着变：目录优先于过期的成员名单（worktree 仍回到所属仓库） | `host/core.js` 的 `resolveSessionRoot` + `resolveRootSync` | `resolveSessionRoot: the directory the session runs in beats a stale membership` |
| 底栏显示「压缩 N」/「压缩失败」，不再只看得到后端口径 | `client.js` 的 DockStatus | 手动看（`npm test` 208） |
| 「到线压缩不可用」不再谎报：自实现压缩也是后端 | `/state.compact` 新增 `platform` / `self`；client 只在两者皆无时亮红灯 | `test/surface.test.mjs` 同一条用例的后三个断言 |

`npm test` 204 / `npm run accept` 55，两条新用例都做过负控（改回旧代码会红）。

### 重启后怎么确认

1. 状态条从「到线压缩不可用」变成「到线压缩：自实现（平台未注册）」。
2. 看板顶部项目名 = 当前会话的工作区（powerdsh-plugin），不再是 OperatingSystem。
3. 触发一次压缩后再打开该会话：`compaction/start` 的 `turn` 必须是 `null`。

### 仍有风险

`compactAtPressure` 0.5 + 长会话 = 每轮都在压缩边界上。万一又见到同一条报错，先
把 `config.selfCompaction` 设成 `false` 保住会话，再去修，不要连开两次。

