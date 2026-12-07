# powerdsh

> 以**项目**为单位的长程工作台：一次任务 = 一个隔离 worktree + 一次自动快照 + 一份蒸馏后的 markdown 记忆。
> 对话结束时把结论沉淀进 `.pdsh/`，下一个会话靠检索而不是靠"记得"，上下文压力可见、可控。

DSH 插件（bundle），双面：主机面给 9 个 `pdsh_*` 工具 + 1 条 `/pdsh/api` 路由（14 个动作），客户端面给右侧栏看板（清单 / 关系图）、输入框开关、状态条和设置页。

## 它解决什么

| 问题 | PowerDSH 的做法 |
|---|---|
| 长任务做着做着上下文爆了 | 每轮结束快照提交，压力量化（`pressure.ratio`），>65% 时提示先委派/收尾 |
| 换个会话就"失忆" | 任务收尾蒸馏成 `nodes/*.md`，系统上下文只放预算内的**目录**，正文按需 `pdsh_memory_search` / `pdsh_memory_get` 取 |
| 边改边污染用户工作区 | 每个任务切独立 worktree（`PowerDSH-task-NNN` 分支），提交与合并全走 plumbing，不动用户的 `HEAD`/索引/工作区 |
| 大活儿一个上下文装不下 | `pdsh_fanout` 把目标拆成可直接粘贴的分片提示词，主智能体保留编排与验收 |

## 安装

本机已装好（profile 里 `powerdsh` 是软链 → 本目录，改完即生效；改 `client.js` 需要重开页面，改 `host/` 需要重启 DSH）：

```
~/.dsh/profiles/desktop/node_modules/powerdsh -> C:\UserSpace\EthanYan\Developin\powerdsh-plugin
~/.dsh/profiles/desktop/package.json  dsh.profile.bundles 里含 "powerdsh"
```

新机器手动装：

```bash
# 1) 软链进目标 profile（Windows 用 mklink /D）
mklink /D "%USERPROFILE%\.dsh\profiles\desktop\node_modules\powerdsh" "C:\UserSpace\EthanYan\Developin\powerdsh-plugin"
#    Git Bash: ln -s /c/UserSpace/.../powerdsh-plugin ~/.dsh/profiles/desktop/node_modules/powerdsh
# 2) 在 profile 的 package.json 里把 "powerdsh" 加进 dsh.profile.bundles
# 3) 重启 DSH
```

## 用法

### 工具（面向智能体）

| 工具 | 作用 |
|---|---|
| `pdsh_project {action:status\|authorize\|list}` | 项目状态（分支/脏文件/压力）、把仓库根授权为项目、列出已授权项目 |
| `pdsh_task_start {goal, worktree?}` | 开任务：切 `PowerDSH-task-NNN` worktree，写 journal |
| `pdsh_task_done {summary, nodes[]}` | 收尾：蒸馏节点 → 删 journal → 合并任务分支 → 打 `pdsh/task/<id>` 标签 |
| `pdsh_memory_search {query}` / `pdsh_memory_get {id}` | BM25 检索（标题/摘要/标签）→ 取全文（默认 4000 字符） |
| `pdsh_fanout {goal, slices[]}` | 拆片：给出每片可直接粘贴的提示词 |
| `pdsh_fetch {url, save?}` / `pdsh_download {url, filename?}` | 用本机网络抓网页/接口取正文；下载到 `.pdsh/downloads/`（50MB 上限）。文件名里的 `..`、绝对路径和盘符会被剥掉，结果**锁在各自的基目录里**（`fetch` 存 `.pdsh/pages/`，下载存 `.pdsh/downloads/`），不会落到仓库根或覆盖源码 |
| `pdsh_journal_note {text}` | 往任务流水追加一条（决策/死路/证据） |

### 回答可视化（`pdsh` 代码块 → 卡片）

回复里写一个 `pdsh` 代码块，客户端会用卡片替换它（`conversation.chat.markdown.fence`，语言键 `pdsh`，与 diff/math 同一机制）。语法只有五种行：

```pdsh
title: 压缩能力
progress: 66
状态: 不可用（宿主无 compaction 服务）
- 证据：probe.root.compaction = false
note: 重启后复查
```

- `title:` 卡片标题（或第一行 `# 标题`）
- `progress:` 0–100，越界会被夹紧，带 `%` 也认
- `甲: 乙` 渲染成键值行
- `- 条目` 渲染成要点列表
- `note:` 底部一行浅色备注

这套解析是纯函数 `pdshFenceModel()`，有 6 例单测；渲染失败最坏也只是显示原始代码块。

### 项目是自动接管的

不需要先去设置里点授权：进入一个会话，PowerDSH 会把这个会话所在的工作区**当场接管**为项目——

- 已经是 git 仓库根 → 直接建 `.pdsh/` 与 `PowerDSH` 分支
- **普通目录（没有 git）→ 先 `git init` + 一个空提交，再接管**（提交用 `PowerDSH <pdsh@localhost>` 身份，不依赖本机全局 git 配置）
- 已有仓库但还没有提交 → 补一个空提交再接管

会刻意跳过的：盘根、用户 home、系统临时目录，以及 DSH 自己的 `deepseek-harness-default-workspace`（你最早说过不要动公共工作区）。想彻底关掉：项目配置里 `autoAuthorize: false`。测试里用 `PDSH_ALLOW_TEMP_ADOPT=1` 才能接管临时目录。

### 记忆从哪来

每轮结束把**这一轮的对话正文**追加到 `.pdsh/journal/<日期>-<任务>.md`：用户/助手文本保留，工具只记名字（去重、最多 12 个），推理块丢弃，单轮上限 `journalTurnMaxChars`（默认 4000 字符，超出截断并标注原文长度）。子智能体的会话不落盘——那是工作细节，不是项目记忆。任务收尾时流水与新节点在同一个提交里处理，流水随即删除。

**蒸馏的两个来源**：默认由主模型在 `pdsh_task_done` 里给出节点（零额外计费）；如果你把 `distillWithLlm` 打开，且收尾时**没给节点**，插件会拿这份流水调一次模型蒸馏（provider/model 取当前会话的 `requestContext()`，输出只接受中文 JSON 数组，最多 `distillMaxNodes` 条，失败自动回落到单条兜底节点并记 warning）。

### 界面（面向人）

- 右侧栏 **记忆看板**：检索、看节点、编辑保存、重建索引、索引健康检查；有多个已授权项目时，标题旁是**项目切换**（选择即换库，刷新保持当前选择）。
- 右侧栏 **按任务分组**：清单视图里可切「按任务分组 / 平铺」，同一 `task` 的节点归一组，组头显示条数，点击折叠；手写记忆归「未分任务」并排在最后。
- 右侧栏 **导出**：把整库记忆写成一份 markdown（`.pdsh/exports/<日期>-memory.md`，最多 500 条）并提交到 `PowerDSH` 分支——可分享、可 grep、可 diff。
- 右侧栏 **关系图**：「清单 / 关系图」切换。边 = 同一任务或共享标签（同任务实线；共享标签虚线，越粗代表共享越多）；节点半径随度数增长、同任务同色；点节点进正文详情。布局用节点 id 播种，同样数据每次画出来是同一张图。
- 输入框左下 **PowerDSH 开关**：只对当前会话生效（`~/.dsh/powerdsh/sessions.json`）。
- 输入框下方 **状态条**：任务/分支/上下文压力条/续推状态（`续推待命` = 没有活动任务、`续推待投递` = 宿主已排队等页面投递、`续推 N` = 本轮第 N 次；悬停看宿主给的 `lastReason`）。
- 看板顶部 **续推计数**：`续推 x 排队 / y 投递 / z 跳过 · 最后原因`——「开关开着却不续推」现在能直接看出卡在哪。
- **设置 → PowerDSH**：显示当前自动接管到的项目与已授权列表；开关有「自动接管工作区 / 自动提交 / 注入目录 / 子智能体注入 / 记录对话 / 蒸馏 / 到线压缩」以及注入上限。**没有手动填路径授权那一行了**——工作区进来就接管。

### 配置（`<项目>/.pdsh/config.json`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `injectEnabled` | `true` | 把记忆目录注入系统上下文 |
| `injectTokenCap` | `2400` | 注入预算（低于 200 会被忽略） |
| `injectInSubagents` | `false` | 子智能体也注入（默认不，省 token） |
| `autoCommit` | `true` | 每轮结束快照到 `PowerDSH` |
| `orchestrate` | `true` | 注入编排规则 |
| `autoContinue` | `true` | 自动续推：任务未收尾时，干净结束一轮后排一条续推指令；页面**只在输入框为空且空闲**时投递 |
| `autoContinueMaxRounds` | `8` | 自动续推轮次上限 |
| `autoContinueWithoutTask` | `true` | 没开任务时也续推（`pdsh_project action=pause` 就是关它） |
| `autoAuthorize` | `true` | 进入工作区就自动接管为项目（无 git 也会 init）；关掉则退回手动授权 |
| `journalTurns` | `true` | 每轮结束把对话正文追加到任务流水（关掉就只留 `pdsh_journal_note` 的手写记录） |
| `journalTurnMaxChars` | `4000` | 单轮记录上限，超出截断并标注原文长度 |
| `distillWithLlm` | `false` | `pdsh_task_done` 没给节点时，用 `ctx.llm` 读流水自动蒸馏（**一次任务一次模型调用**，默认关） |
| `distillMaxNodes` | `4` | 自动蒸馏的节点数上限 |
| `compactAtPressure` | `0.5` | 上下文压力 ≥ 这个值就在轮次结束/轮次开始时尝试压缩（`0` 关掉）。宿主有 `ctx.compaction` 就用它；没有则由插件自己压（`selfCompaction`，见下） |
| `compactDistill` | `true` | 到线时是否先蒸馏（**不受 `distillWithLlm` 限制**：到线就是为了先保住事实；不想多花那次调用才关掉） |
| `selfCompaction` | `true` | 宿主没有 `ctx.compaction` 时**由 PowerDSH 自己折叠会话**（协议与官方后端一致）；关掉就只蒸馏不压缩 |
| `compactionRetainTail` / `compactionMinNodes` | `24` / `12` | 保留尾部多少个事件、至少折叠多少个才值得一次模型调用 |
| `fetchMaxChars` / `downloadMaxBytes` | 6000 / 50MB | 抓取与下载上限 |

## 自测

纯 `node:test`，无依赖、不需要 DSH 在跑；每个用例在临时 git 仓库里跑，`DSH_HOME` 指向临时目录，**不会碰你真实的项目注册表和会话开关**。

```bash
npm test          # = node --test test/*.test.mjs（本机 node 不接受目录参数 test/）
npm run test:watch
npm run accept    # 按 README 逐条验收（临时仓库 + 临时 DSH_HOME，约 5 秒）
npm run accept -- --live http://127.0.0.1:55204 --project <已授权项目>   # 外加活体 HTTP 与一轮真任务
npm run bench     # 1000 节点基准：索引重建 / 检索 / 注入 / 导出（含端到端）
```

`npm run bench` 用 1000 条合成节点测五个操作并打印中位数，超过阈值（buildIndex 20s、search 2s、inject 1s、导出渲染 5s、导出端到端 30s）就以 exit 1 失败——大库退化会被它挡在合并前。

`npm run accept` 会把本文档的说法和实现做机械比对（工具表、路由数、配置默认值），再在临时仓库里跑完整链路；**文档漂移会被它挡下来**，不需要人肉核对。

覆盖：git plumbing（不碰 HEAD/索引）、冲突与已合并判定、节点/索引/BM25/注入预算、授权脚手架、任务全链路（worktree → 提交 → 合并 → 打标 → journal 删除）、`/pdsh/api` 全部动作与守卫（跨源 403、未知动作 404、入参 400/409）、续推闸门与指令正文（`continueDecision` / `continuationDirective`）、对话落盘（`messageText` / `renderTurn` / `recordTurn`：顺序、续推标注、工具去重与 12 个上限、截断、游标不重复写）、`wire()` 接线（假 ctx 触发真 `session/event` → 真仓库里出现 journal 文件 + PowerDSH 前进一个提交）、以及**客户端半边**：用 `node:vm` 在假 window 里加载真的 `client.js`，断言 5 个 slot 的 id/order、tab 类型与 guide、`pdshComposerBusy` 的放行矩阵。

## 目录

```
index.js           主机入口（全部逻辑在 host/）
host/core.js       项目定位、git plumbing、注册表、配置/状态、工具函数
host/project.js    授权（.pdsh/ + PowerDSH 分支 + 首个快照）、项目状态
host/memory.js     journal、节点、索引重建、BM25 检索、注入文本、任务开始/收尾
host/surface.js    HTTP 路由（/pdsh/api）+ 9 个工具 + 系统提示词 + Cordis 接线
client.js          看板 tab、输入框开关、状态条、设置页、工具卡片
test/              node:test 自测（helpers + core/project/memory/task-flow/surface
                   + continue/journal-turn/wiring/client-boot）
docs/DETAIL.md     功能说明与设计取舍
```

## 当前状态与交接

- 已能用的能力、等重启才生效的修复、首次压缩的观察点，都写在 [docs/HANDOFF.md](docs/HANDOFF.md)。
- 一句话：**核心链路（任务/记忆/注入/续推/导出/自检）现在就能用**；`selfCompaction` 的首次真跑要等下一次重启，代码与单测已就绪。
- 自动续推当前是 **paused**（会话级），恢复：`pdsh_project {action:'resume'}`。

## 已知限制

- 只接受**仓库根**作为项目（子目录会明确拒绝，`not-repo-root`）。
- 两个任务分支改同一处代码时合并会 `conflict: true` 并**保留原分支不动**，需要人工处理。
- 索引是派生物，可随时从 markdown 重建；节点 id = 日期 + 标题 slug，同一天同标题会覆盖。
- 自动续推仍需要**页面开着**：宿主无法往活会话追加消息（`cannot append outside a SessionStore`），指令由页面经 composer 同一条路提交。投递有守卫——输入框有草稿、有附件、或正在提交（`phase !== 'plain'`）时一律等待，绝不覆盖你正在打的字；队列 2 分钟过期。
- **提问 = 暂停，不是收尾**：一轮结束时如果 agent 最后一句是在问用户（句末问号、「要不要 / 需不需要」开头、或短句里的「A 还是 B」），续推会暂停（dock 显示「等你回答」），任务保持打开、轮次保留；你回答的那一轮结束后续推自动接上。需要拍板的场景建议用 `ask_user_question`（带选项的卡片），它不会打断续推。
- **上下文到 50% 先存事实再压缩**：`pressure.ratio ≥ compactAtPressure`（默认 0.5）时，插件先把这一轮的流水蒸馏成记忆节点并提交，再调用 `ctx.compaction.compactNow()` 强制压缩；压缩后如果压力只降了不到 2 个点，下一轮不会重复压（避免为一点波动连续烧模型调用）。两步都 fail-open，压缩失败不影响这一轮结束。
- **自己当压缩后端**：宿主没装 compaction 实现时，PowerDSH 按平台协议自己折叠会话——`compaction/start` → 一条带 `compact-checkpoint` source、`surfaceOp: replace` 的摘要消息 → `compaction/summary` → `compaction/end`。安全规则：**只在工具调用/结果配平为 0 的切点动手**（否则会把工具调用和结果拆开，冷恢复直接崩）、保留尾部、任何失败只追加 `compaction/end{error}` 并放弃。区间选择是纯函数 `pickCompactionRange()`，12 例单测覆盖平衡切点、尾保留、最小规模与失败路径。
- **发起对话前也会查**：除了轮末，`agent/pre-step` 在**每轮第 1 步进入模型之前**再查一次窗口——所以“上一轮攒满、这一轮开新对话”时是**先压缩再对话**，模型看到的就是压缩后的历史。中间步骤（step>1）不压，避免在自己正踩的那一步下面改写历史。
- **"我做完了"有正式出口**：`pdsh_project {action:'pause'}` 停掉会话级续推（任务级不受影响），`action:'resume'` 恢复。没有这条出口时，agent 只能靠耗尽 8 轮预算才会停——那是拿轮次当停表。
- **插话不消耗轮次、也不取消续推**：只有「指令驱动」的轮次才算一轮预算；你自己打字插一句，预算会被清零（人在掌舵时"是不是在空转"这个判据不成立），续推继续。
- **轮次用完不静默停**：到 `autoContinueMaxRounds`（默认 8）时 dock 会弹一张决策卡——「续推轮次用完（8/8）：继续推进还是现在收尾？」。点「继续推进」= 轮次重置并立刻排一条授权指令；点「现在收尾」= 排一条收尾指令让 agent 蒸馏并关任务。两个按钮都走同一条页面投递路径。
- `client.js` 改动后要刷新页面才轮到新客户端；`host/` 改动不会热重载，必须重启 DSH。
- 任务分支残留在盘上（冲突后人工处理过、或任务没收尾就退出）时，下次同名任务会**接管**该分支，返回里带 `reusedBranch`；worktree 目录被删掉时收尾会报 `worktree commit failed`，不再当成「没有改动」。
- **强制压缩需要宿主提供 `ctx.compaction`**。DSH 把它做成可替换槽位（抽象包 `@deepseek-ai/dsh-compaction` + 官方实现 `@deepseek-ai/dsh-compaction-basic`，随 `dsh-base` 发运）。本机 profile 原本把 compaction 组 `isolate: {compaction: true}` 且把行指向已禁用的 `dsh-super-code/compaction`，导致服务既不存在也不可见；修法是把那行改回 `@deepseek-ai/dsh-compaction-basic` 并去掉 isolate，重启后 `/state` 的 `compact.serviceSeen` 会变成 `yes`。服务缺失时插件只做"到线蒸馏"，不会报错。
- 打开 `distillWithLlm` 后，每次收尾没带节点就产生**一次模型调用**；这是唯一会自己花钱的路径，默认关闭。蒸馏失败不会阻断收尾（回落成一条自动节点 + warning）。
- `pdsh_fanout` 只产出提示词，真正的并发由 Harness 的 `subagent` 执行，深浅与模型策略留在框架侧。
