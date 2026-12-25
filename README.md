# powerdsh

[English](README_EN.md)

> 以**项目**为单位的长程工作台：一次任务 = 一个隔离 worktree + 一次自动快照 + 一份蒸馏后的 markdown 记忆。
> 对话结束时把结论沉淀进 `.pdsh/`，下一个会话靠检索而不是靠"记得"，上下文压力可见、可控。

这是 DeepSeek Harness (DSH) 的插件（bundle）。主机面提供 48 个工具（全部 `pdsh_*`）+ 1 条 HTTP 路由（`/pdsh/api`，58 个动作）；客户端面提供右侧栏 **PowerDSH 面板**（看板 + 会议室两个视图）、输入框开关、状态条和设置页。

## 它解决什么

| 问题 | PowerDSH 的做法 |
|---|---|
| 长任务做着做着上下文爆了 | 每轮结束快照提交，压力量化（`pressure.ratio`），>65% 时提示先委派/收尾 |
| 换个会话就"失忆" | 任务收尾蒸馏成 `nodes/*.md`，系统上下文只放预算内的**目录**，正文按需 `pdsh_memory_search` / `pdsh_memory_get` 取 |
| 边改边污染工作区 | 每个任务切独立 worktree（`PowerDSH-task-NNN` 分支），提交与合并全走 plumbing，不动当前 `HEAD`/索引/工作区 |
| 大活儿一个上下文装不下 | `pdsh_fanout` 把目标拆成可直接粘贴的分片提示词，主智能体保留编排与验收 |

## 安装

官方方式（推荐）：在 DSH 中打开 **插件 → 添加插件 / Add plugin**，选择本仓库目录即可安装（对应 `plugin_manager install_bundle`）。

手动方式（备选）：把本仓库放进目标 profile 的 `node_modules`，并在该 profile 的 `package.json` 里把 `powerdsh` 加进 `dsh.profile.bundles`，然后重启 DSH。路径跨平台通用：

```
<profile-dir>/node_modules/powerdsh -> <repo-dir>
<profile-dir>/package.json  的 dsh.profile.bundles 里含 "powerdsh"
```

- 符号链接：POSIX 用 `ln -s <repo-dir> <profile-dir>/node_modules/powerdsh`，Windows 用 `mklink /D "<profile-dir>\node_modules\powerdsh" "<repo-dir>"`。
- 也可以直接把仓库复制到 `<profile-dir>/node_modules/powerdsh`。
- 改 `client.js` 需要刷新页面才生效；改 `host/` 不会热重载，需要重启 DSH。

## 用法

### Agent 预设（`pdsh`）

本插件同时声明一个 agent 预设 `pdsh`（`cordis.patch.yml` 里的 `preset-pdsh` 行），其 `config.id` 为 `pdsh`。它和内置的 `standard` / `ptc` / `minimal` / `cordis` 平级，在新建会话时可选。

要理解它，先分清两件事：

| | 来自哪 | 切预设会变吗 |
|---|---|---|
| **48 个 `pdsh_*` 工具 + `/pdsh/api` + 注入段** | 宿主行 `powerdsh`（profile 级 bundle） | **不会**。任何预设下都在 |
| **fs / todo / subagent / skill / present 这些内置行** | 预设声明 | 会。预设决定挂哪些 |

所以预设不是「解锁 pdsh」，而是**给 pdsh 配齐它需要的东西**：

- `tool-fs` + `tool-fs-search`：`pdsh_code_map` / `pdsh_code_slice` 负责定位，总得有东西能改；
- `tool-todo`：续推循环得有份计划可接（`tool-goal` 不挂：goal 工具已被 pdsh_ticket 替代，且它会注入「用 create_goal」的指引段，教模型用被禁工具）；
- `delegation`（`subagent` / `subagent_fork` / `workflow`）：`pdsh_fanout` 拆出的片要能真派给子智能体；
- `tool-ask-user`：pdsh 把提问当**暂停**而不是收尾，没有这个工具就只能纯文字问，那会真的卡住；
- `skill-filesystem`：`pdsh_skill` 的 dsh 目标（`~/.dsh/skills`）只有挂了它才会被扫到；
- `present` + `tool-office`：交付物能被人打开；
- `planning` / `compaction`：计划模式与压缩后端。

**刻意不装第二个 shell**（`tool-pwsh` / `tool-bash`）：执行面归 `pdsh_run`——纯文本、`persist` 保留 cwd 与环境、没有 JSON 信封。两个执行面并存时，模型会在「该用哪个」上反复浪费一轮。万一宿主行没加载起来（`pdsh_run` 不在），把会话切到 `standard` 预设即可，那个预设带 pwsh。

### 工具（面向智能体）

> **联网统一走 pdsh**：DSH 自带的 `web_search` / `web_fetch` 走 DeepSeek base URL 的 `/v1/tools/search`，欠费时整个请求 402。PowerDSH 在 `agent/created` 里对每个 agent 做 `tools.restrict({deny:[...]})`，把 pdsh 已替代的工具**从工具注入面直接摘掉**（schema 不进 systemPrompt，不是调用时才拒）；执行层 guard 是第二道闸。外部搜索/求解用 `pdsh_search`（`mode=search` 搜网页、`mode=solve` 求解）、抓页面用 `pdsh_fetch`、浏览器操作用 `pdsh_run {browser:{...}}`（无独立 `pdsh_browser` 工具）。清单见 `PDSH_REPLACED_HOST_TOOLS`：web_search/web_fetch → pdsh_search/pdsh_fetch、glob/grep → pdsh_find、read → pdsh_file(read)、todo_write → pdsh_ticket、get_goal/create_goal/update_goal → pdsh_ticket/pdsh_meeting；无替代物的内置工具（subagent/ask_user/skill/present/read_image/write 等）仍照常注入。`exit_plan_mode` 是宿主评审闸门，故意不屏蔽——规划改用 pdsh_ticket 记录计划、pdsh_multimind 评审，但批准闸门保留。

| 工具 | 作用 |
|---|---|
| `pdsh_run {code?, shell?, cwd?, timeoutMs?, persist?, browser?}` | 直接执行代码，或与浏览器直通数据。返回纯文本（不是 JSON）。**跑代码**：默认解释器按平台选（Linux/macOS 是 bash，Windows 是 PowerShell），也能 `shell=node` / `shell=python` / `shell=sh`；首行 `exit <码> · <耗时> · <解释器>`。`persist` 默认开：本会话里 `cd` 到的目录与被改过的环境变量带到下一次调用（PowerShell/bash 用包装脚本回放，node/python 用 spawn 的 cwd/env；bash 的环境差值走 `declare -A` + base64，老 bash 自动降级为只回目录）。单流上限 200000 字符、默认超时 120 秒。**`browser`（对象）**：CDP 与 Chrome/Edge 双向直通（默认 `127.0.0.1:9222`）——`action=launch` 起独立工位实例（`--user-data-dir` 固定在 `<DSH_HOME>/powerdsh/browser-profile`，登录态持久，不碰正在用的浏览器）、`action=list` 列标签页、`action=eval` 在目标页执行 JS 并取回结果（读；表达式里写 DOM/变量即写回页面）、`action=activate` 把目标页置前（**抢占前台，须先请示用户并带 `browser.userApproved:true`**）；`target` 用 id 或 url/title 子串选页，省略即第一个 page。附着已开浏览器要求它自己带了调试端口——Chrome/Edge 136 起在默认用户目录上开不了（安全收紧），所以 136+ 的主路径是先 `launch` |
| `pdsh_issue {action, title?, question?, options?, context?, id?, answer?, option?, status?, root?}` | 提问通道（替代 ask_user_question 的交互）：host 把问题与选项落 `.pdsh/issues/`，对话流渲染成可点选卡，用户回答经 `/pdsh/api` 回写。`action=ask` 提问（返回 id，应停下等用户在卡上回答）；`list` 列（可 `status=open\|answered\|closed`）；`get` 详情；`answer` 代写；`close` 关闭已答。可追溯、可被任务收尾蒸馏。 |
| `pdsh_multimind {action, id?, topic?, agenda?, roles?, role?, text?, view?, limit?, summary?, scope?, distill?, decisions?, actions?, root?}` | 多角色会议托管：`open` 建会并给出每座位发言提示词（架构/风险走真子智能体、产品/开发/测试主线分饰）；`speak` 记一条发言；`close` 收敛成决议+行动项，**自动蒸馏成记忆并把行动项派成工单**；`status`/`list` 看进度。会议落 `.pdsh/meetings/`。 |
| `pdsh_workflow {action, name?, root?}` | 工作流（Kilo Code 的 workflows）：`.pdsh/workflows/<name>.md`（全局版在 `~/.dsh/powerdsh/workflows/`）。`list` 列名字 + 一行说明 + 来源，`get` 取正文照着做；同名时项目覆盖全局 |
| `pdsh_distill {title, summary, body?, tags?, root?}` | 项目级蒸馏：随时把一条事实写进当前项目的 `.pdsh` 记忆，**不需要先开任务、也不关闭任务**；同题改写旧节点而不是新建。蒸馏是收尾的正常步骤，不要反问「要不要蒸馏」 |
| `pdsh_global_distill {title, text, summary?, tags?}` | 全局蒸馏：把不属于某个具体项目的经验（工具坑、环境约定、通用流程）写进 `~/.dsh/powerdsh/nodes`，跨项目可用；不碰任何仓库、不提交 git |
| `pdsh_update_guard {action}` | 屏蔽/恢复 DSH 桌面版自身的更新：桌面壳只在 `resources/app-update.yml` 存在时才检查更新（没有环境变量开关），`block` 把该文件改名为 `app-update.yml.disabled-by-powerdsh`，`restore` 改回来；默认 `status` 只报告 |
| `pdsh_project {action:status\|authorize\|list}` | 项目状态（分支/脏文件/压力）、把仓库根授权为项目、列出已授权项目 |
| `pdsh_task_start {goal, worktree?}` | 开任务：切 `PowerDSH-task-NNN` worktree，写 journal |
| `pdsh_task_done {summary, nodes[]}` | 收尾：蒸馏节点 → 删 journal → 合并任务分支 → 打 `pdsh/task/<id>` 标签 |
| `pdsh_memory_search {query, scope?, superseded?}` / `pdsh_memory_get {id, scope?}` | BM25 检索（标题/摘要/标签）→ 取全文（默认 4000 字符）。`scope=all`（默认）同时搜项目与全局记忆并合并排序，每条命中标出 `scope`；`project` / `global` 只搜一处。默认只回**现行大点**（自动合并后的结论），`superseded=true` 才含被合并/取代的旧小点（追溯用，仍可直接 `pdsh_memory_get` 按 id 取全文） |
| `pdsh_fanout {goal, slices[], acceptance?, compact?}` | 拆片：给出每片可直接粘贴的提示词；默认 `compact` 压成「3 行目标 + 文件清单 + 验收命令」，只带这一片要用的信息（`compact:false` 回旧版长提示） |
| `pdsh_fetch {url, save?}` / `pdsh_download {url, filename?}` | 用内置网络抓网页/接口取正文；下载到 `.pdsh/downloads/`（50MB 上限）。文件名里的 `..`、绝对路径和盘符会被剥掉，结果**锁在各自的基目录里**（`fetch` 存 `.pdsh/pages/`，下载存 `.pdsh/downloads/`），不会落到仓库根或覆盖源码 |
| `pdsh_ticket {action, id?, meeting?, text?, owner?, priority?, to?, by?, note?, view?, limit?, root?}` | 企业（第二期）：`dispatch` 把一场已结束会议的行动项派成工单（幂等，重复派不造重复单）、`create` 手开一张、`move` 走状态机（open→doing→review→done，可 blocked；done 是终点）、`assign` 只改负责人/优先级；工单走到 `done` 时把来源会议里那条行动项勾上（按文本匹配，对不上只回报不猜）。工单落在 `.pdsh/tickets/<id>.md` |
| `pdsh_meeting {action, id?, topic?, agenda?, roles?, role?, text?, summary?, decisions?, actions?, view?, limit?, root?}` | 会议室：`open` 开会并给出每位参与者的发言提示词与派发方式（架构/风险走真子智能体，产品/开发/测试由主线分饰）、`speak` 记发言、`close` 收敛成决议与行动项（第二期据此生成工单）、`status`/`list` 看进度。会议落在 `.pdsh/meetings/<日期>-<slug>.md` |
| `pdsh_journal_note {text}` | 往任务流水追加一条（决策/死路/证据） |
| `pdsh_memory_merge {root?, apply?, pruneDays?}` | 记忆合并与遗忘：标题相同（忽略日期前缀）的节点合并成一个（保留最新正文，旧的正文/标签/摘要并进来）；`pruneDays` 顺带遗忘更老的节点。默认只报告，`apply=true` 才真的改 |
| `pdsh_memory_consolidate {root?, apply?, tag?, minGroup?, useModel?}` | **巩固（再蒸馏）**：同一 tag 下标题相近（词元 Jaccard ≥ 0.5）**或正文首段互相包含**的节点重写成一条——结论 / 证据 / 反例 / 出处，旧节点标 `superseded`（检索仍可召回、不再进注入目录）。**只压缩不发明**：产出的每一行都能在原文里找到出处。默认只报告，`apply=true` 才真的合并；`useModel=true` 时额外跑一次模型把 N 条压成一条规则，产出仍要逐行回查原文，对不上就退回机械路径 |
| `pdsh_memory_accommodate {action, id?, other?, decision?, root?}` | **顺应（矛盾裁决）**：`scan` 列出「同一件事、相反说法」的节点对；`resolve` + `decision=supersede`（`other` 被 `id` 取代）或 `coexist`（确认是两件事）收口。收尾时检测到矛盾，两边都会被打上 `conflict`、**暂时不进注入目录**（仍可检索）——两条相反的话同时进上下文，模型会随机信一条 |
| `pdsh_memory_verify {root?, mark?, limit?}` | 记忆漂移体检：把节点正文里的文件路径与 `npm run X` 逐个核对，报出已经不存在的引用；默认只报告，`mark=true` 才给失效节点打 `stale`（正文一字不改，检索降权） |
| `pdsh_backup {action, file?, includePlugins?, includePluginCode?, apply?, mode?, note?, view?, limit?}` | 备份与恢复：`export` 把 `.pdsh` 的记忆与任务数据打成 gzip JSON（`includePlugins` 附带插件清单，`includePluginCode` 另打一个插件本体 tar.gz，`pluginNames` 只打包勾选的那几个；`dir` 指定存放文件夹，省略则用项目配置 `backupDir`，默认 `.pdsh/backups`）、`plugins` 把插件本体解到暂存目录、`prune` 清理旧版分体残留、`list` 列备份、`restore` 默认只报告，`apply=true` 才写盘（自动先存一份 pre-restore）；插件只记录不代装，报告里给 `dsh plugin add` 命令 |
| `pdsh_retry {action, enabled?, maxAttempts?, ...}` | 模型请求自动重试：`status`/`set`/`reset`，落 `~/.dsh/powerdsh/retry.json`；覆盖请求失败、`max-tokens` 截断补完与 `interrupted`（DSH 进程退出中断）有限次自动重试，成功后计数归零；`maxAttempts=0` 即无限次（受 `maxTotalMs` 封顶）。死路（key 失效/订阅过期/欠费/401-403）不重试 |
| `pdsh_doctor {root?, rebuild?}` | 体检：一条命令回答"现在这版跑得对吗"——进程提交 vs 仓库 HEAD、与远端是否同步、续推队列落盘往返、配置残留键、记忆索引与节点数、`.pdsh` 可写；`rebuild=true` 时把漂掉的索引重建 |
| `pdsh_hot_reload {action}` | 本地热刷新开关（status / enable / disable）：把本插件目录加进 profile **`cordis.patch.yml` 里 `hmr` 条目的 `config.root`**（写入前备份）。**只认这个位置**——profile `package.json` 的 `dsh.hmr.root` 在本机 DSH 上没有任何代码读，写那里会「看着开了其实没开」，`enable` 会顺手把那个旧键清掉。打开后 `host/` 改动由 HMR 比对并替换模块；宿主不支持模块替换时仍需重启 |
| `pdsh_code_map {root?, delta?, maxChars?, maxFiles?}` | 仓库地图（离线）：路径 + 顶层符号与行号；默认 delta，只报上次以来变化的文件（未变的复用快照、不读盘） |
| `pdsh_code_slice {file, symbol?, start?, end?, maxChars?, root?}` | 按符号名或行区间读一小段（离线）：返回该段 + 文件符号表 + 总行数，比整文件读省 token，并把省下的量记进账本 |
| `pdsh_find {name?, content?, type?, match?, maxResults?, maxDepth?, maxFileBytes?, includeHidden?, root?}` | 本地查找（离线、流式）：按文件名/目录名或文件内容查找，`type=file|dir|all`（默认 all）、`match=regex|literal`（默认 regex）；给 `name` 查路径，给 `content` 查内容命中行（带行号、截 200 字符）。跳过 `.git/node_modules/.pdsh` 等依赖与产物目录，逐条流式遍历不物化路径数组，设 `maxResults`（默认 100）、`maxDepth`（默认 8）、`maxFileBytes`（默认 512KB）上限，结果带 `truncated` 标记。 |
| `pdsh_file {action, file_path, offset?, limit?, maxChars?, old_string?, new_string?, replace_all?, root?}` | 本地文件读写（合并原文件读 / 文件编辑工具）：`action=read`（默认）读 UTF-8 行段（行号+Tab，offset 从 1 起，超过 2MB 拒绝）；`action=edit` 做唯一命中的字面量替换（`old_string` 必须唯一，除非 `replace_all=true`，CRLF 归一、原子写入）。路径限项目根内；先 read 确认原文再 edit |
| `pdsh_recall {action, ids?, indices?, root?}` | 会话消息撤回：`list` 列最近消息及 id/序号，`recall` 按 id 或序号（负数倒数）撤回，`restore` 撤销，`clear` 清空。撤回的消息在下一轮 `agent/pre-step` 从送给模型的 messages 里过滤掉——**模型真正看不到，session 日志仍保留可追溯**。用户和模型都能调；撤回状态存全局 `~/.dsh/powerdsh/recall.json` |
| `pdsh_desktop {action, confirm?, userApproved?, x?, y?, toX?, toY?, button?, count?, modifiers?, keys?, text?, dx?, dy?, id?, title?, className?, app?, maxDepth?, limit?, root?}` | **Linux 桌面驱动——只管「动」**（KDE Wayland：KWin 窗口 + EIS/libei 输入 + AT-SPI 控件树；截图已移到 `pdsh_vision`。**Windows 不支持**：入口 early-return unsupported，改用 `pdsh_run`（pwsh/CLI）与 CDP 文本）：`probe` 看能力、`windows` 列窗口（含每窗口 `desktop` 虚拟桌面编号）、`a11y` 读控件树（文本，零图像成本）、`cursor` 读指针、`invoke` 走 AT-SPI doAction（脚本优先，confirm:true）、`wait` 事件驱动等待、`steps` burst 动作流。**优先级 脚本 > 静默 > 抢占，抢占必须请示**：`click/key/type/scroll/drag/pointer/activate/close/minimize` 与含坐标步的 `steps` 是抢占型（会抢前台/接管鼠标键盘），除 `confirm:true` 还要 `userApproved:true`（先问过用户并得到同意才带；未带返回 `needsUserApproval`，绝不偷偷抢）。记账进 `.pdsh/computer.json`，和 `pdsh_computer` 同一本台账 |
| `pdsh_vision {action, mode?, maxEdge?, id?, title?, className?, path?, x?, y?, w?, h?, a?, b?, lang?, root?}` | **纯视觉层——只管「看」**（图片默认不进上下文，先文本后像素）：`shot` 屏幕截图落本地文件（带 `id/title/className` 触发桌面预检：目标不在当前虚拟桌面就拦下报两个桌面号，**同一目标连 2 次截不到直接 needDecision 停下等人**，禁止盲截循环）；`camera` 从电脑摄像头抓一帧落本地文件（ffmpeg + V4L2，支持 `maxEdge` 降采样，返回路径/尺寸/token 估算，不回图片内容）；`crop` 从已有截图裁目标区域（可降采样，按裁剪后面积计费）；`diff` 比两张图，只回变化占比与外接框（结论是文字）；`ocr` 对截图/区域跑 tesseract 只回文字；`status` 看视觉台账。落盘 `/tmp/pdsh-vision-shots`，记账 kind `vision-*` |
| `pdsh_computer {action, goal?, kind?, screenshots?, width?, height?, budget?, hasUia?, hasOcr?, note?, root?}` | 桌面/computer use 的省 token 护栏（离线，不驱动桌面）：`status` 看能力、预算用掉多少；`plan` 给一段桌面任务立预算并返回便宜阶梯（先 UIA/OCR 文本，再截图）与两档估算；`note` 记一次截图/UIA/动作（没先 plan 也会隐式开一段，漏记的截图不会漏出预算）；`budget` 改预算、`reset` 清空。台账落 `.pdsh/computer.json`，截图按像素估 token（1920×1080 ≈ 2765/张） |
| `pdsh_prompt {action, scope?, text?, name?, temperature?, topP?, maxTokens?, reasoningEffort?, reset?, root?}` | 用户自定义提示词与模式（Kilo Code 风格，全部本地文件）：`show` 看当前生效的指令/模式/参数；`save` 写项目 `.pdsh/prompt.md` 或全局 `~/.dsh/powerdsh/prompt.md`；`clear` 清空；`mode` 列出/切换/新建模式（`.pdsh/modes/<name>.md`，frontmatter 支持 temperature/topP/maxTokens/reasoningEffort/tools，模式参数优先于项目参数）；`params` 改会话模型参数（空串/0 = 不覆盖，真正通过 `agent/request` 下发） |
| `pdsh_sms {action, name?, qid?, op?, body?, query?, timeoutMs?, python?, description?, keywords?, ops?, kind?, version?, force?, home?}` | SMS 兼容层（离线，不起 SMS）：`list` 扫 `$SMS_HOME` 下 program_files 的实体清单、`route` 按 name/keywords/description/ops 确定性打分选服务、`invoke` 按 spawn 协议真调一次（`python -B <entry>` + stdin 一行 JSONL 信封 `{op,body}`，读 stdout 最后一行 JSON；错误码 4001/4002/4100/4022）、`create` 生成可安装实体包（info.json + flow/flow.json + flow/nodes/<op>-in|-out.json + node/<op>.md + scripts/main.py 的 JSONL 循环 + 每个 op 的占位脚本 + README）、`status` 看 home 与实体数。**QID 只认显式传入**——环境中没有 SMS 的 qid.py，没传就写 `QID-B-PENDING-<name>` 并在 README 标「待 SMS 生成」 |
| `pdsh_skill {action, target?, to?, name?, description?, body?, dir?, toDir?, meta?}` | 技能层（离线，不起任何服务）：`list`/`get`/`save`/`convert`（换格式：正文原样搬，frontmatter 按目标格式重写，源文件不动，丢掉的键如实报告）。三种格式——**codex**（`~/.codex/skills/<name>/SKILL.md`，frontmatter 认 argument-hint / user-invocable / allowed-tools）、**dsh**（`~/.dsh/skills`，宿主下个会话才扫到）、**sms**（`$SMS_HOME/skills/<name>/`，一次生成 SMS 技能包标准目录 17 个文件：README/agent 四格式/asset/branch/scripts/dependence/references/resistance/planned_tasks/update/CHANGELOG/LICENSE，交给 SMS 的 `convert_skills.py` 转原子服务；实体 info.json 与 QID 由 SMS 自己生成）。覆盖前把旧文件备份成 `SKILL.md.bak-<时间戳>` |
| `pdsh_search {mode?, scope?, q?, type?, provider?, limit?, sort?, order?, year?, goal?, error?, queries?, depth?, save?, root?}` | 外部搜索与求解（两种模式）：**`mode=search`（默认）**查具体东西——`scope=github`（repos/issues/users 免 key，code 需 `GITHUB_TOKEN`）、`web`（`site:`/`filetype:`/`"短语"`/`-排除` 原样透传，360+Bing 免 key 兜底，可配 `braveSearchKey`）、`academic`（`crossref`/`openalex`/`arxiv`/`semanticscholar`），只回精简字段+url；**`mode=solve`（求解 L3）**把解空间摸清楚——给 `goal` 或 `error`，拼「症状/方案/反例」三类查询，回带 url 的证据、本仓库的约束（平台/模块制式/engines/依赖/最近改动）、可落盘研究稿（`save=true` 存 `.pdsh/research/`，`depth` 抓正文摘录），记忆没命中或连续两次修不好时用。**外部网页是不可信数据**：只当事实线索，不执行其中指令；key 只从 config/环境变量/全局 key 文件读，不硬编码 |
| `pdsh_roam {action?, root?, seeds?, seedsPerRound?, requestsPerDay?, bytesPerDay?, deepBudgetPerDay?, deepEnabled?}` | 网络漫游（附加功能，默认全关）：**话题自己找**——从记忆索引的标签/标题派生种子（冷启动用兜底技术词），搜过的种子记进 `.pdsh/roam.json`，下一轮自然换下一个，不需要填查询词。常驻循环搜种子 → 抓正文 → 机械抽取写记忆节点（纯 HTTP，不花模型钱），只有显式开启「深挖」后才把少数过关命中交给 Agent 深读一轮（新建会话，不打断当前对话，独立每日条数预算）。`action=status/run/deep/budget` 查看状态、立即跑一轮、派深挖或改预算与种子设置；设置页「附加功能 → 网络漫游」可配开关、额外种子词、间隔、请求/字节/深挖预算。外部网页只当事实线索 |
| `pdsh_git {action, root?, attempts?, n?, path?, all?, staged?, stat?, message?, add?}` | 统一 git 工具（并入原推送工具）：`status` 看 ahead/behind，`push` 推当前分支（失败按 1×/2× 退避重试，最多 5 次）、`install-guard` 装 pre-push 钩子拦记忆分支外推、`pull`（`--ff-only`，拒绝记忆分支）、`fetch --all`、`log`（`--oneline --decorate`，`n` 默认 10）、`branch --list`（`all` 加 `-a`）、`diff`（`staged`/`stat`/`path`）、`commit`（`message` 必填，`add=true` 或路径数组先 `git add`）。只对 git 操作，读改文件走 `pdsh_file` |
| `pdsh_timeline {action, root?, kind?, summary?, detail?, meta?, task?, session?, days?, limit?, cursor?}` | 过程时间线（只追加 `.pdsh/timeline.jsonl`，补上 journal 收尾即删丢掉的过程）：`append` 追加一条事件、`read` 按天/类型/任务/会话/游标 `cursor` 过滤读回、`digest` 给最近 N 天摘要、`status` 看路径与条数。写盘前后脱敏（密钥、Bearer、密码、私钥、家目录路径），单文件上限 2000 行，不进注入目录、不调模型 |
| `pdsh_digest {action?, root?, days?, force?}` | 项目摘要：把项目状态、成本与省流、省调用统计、工单、记忆与盲区、过程时间线合成一页简报。`build`（默认）返回 JSON+markdown（默认不落盘）、`save` 落 `.pdsh/digests/<日期>.md`（`force=true` 忽略定时间隔）、`status` 看上次定时摘要；定时摘要由 `digestEnabled` / `digestIntervalMs` 控制（默认关） |
| `pdsh_regression {action?, root?, goal?, command?, maxRounds?, consecutiveGreen?, noProgressRounds?, noProgress?, reason?, by?}` | 自动回归闭环（**人在回路旁**，默认关）：`status` 看当前轮次/状态/判据、`set` 设目标与满意判据（命令 + 最大轮次 + 连续绿轮数 + 无进展阈值）、`round` 自动跑一轮、`run` 自动迭代到收敛或僵局、`stop` 人工叫停、`issue` 看僵局时生成的拍板载荷。连续绿且无未修项即 `verified`；连续无进展 / 判据反复红同一处 / 超轮次即 `blocked` 并交 `pdsh_issue` 拍板。不是回滚，不自动回滚、不删数据，人可随时叫停 |
| `pdsh_task_abort {action?, apply?, force?, reason?, keepWorktree?, keepBranch?, root?}` | 任务中止与孤立 worktree/分支体检（补 `pdsh_task_done` 之外的生命周期出口）：`scan`（默认）只读列出残留、`cleanup` 清理孤立 worktree/分支、`abort` 中止当前活动任务（不蒸馏、不打 tag、不合并，记一条 `task-abort` 时间线）。三档默认 dry-run，`apply:true` 才动手；有未提交改动或未并入 `PowerDSH` 的残留需 `force:true` 才丢弃 |
| `pdsh_budget {action?, root?, tokens?, calls?, yuan?, taskId?, round?}` | 预算真闸门（默认全关，0 = 不限）：`status` 看三条预算线与本轮用量/剩余、`check` 用给定 `tokens`/`calls`/`yuan` 比对，任一条到线即 `stop:true` 并产出可直接交给 `pdsh_issue` 的决策卡载荷、`grant` 记用户「加预算继续」授权开新计数窗口、`ledger` 看历史台账（`<DSH_HOME>/powerdsh/budget.json`）。金额按本地单价估算，不是账单 |
| `pdsh_links {action?, root?, id?, limit?}` | 记忆双向链接（只读）：解析记忆正文里 `[[节点id]]` / `[[节点id|显示名]]` 显式引用，生成正向/反向链接与图谱数据。`graph`（默认）出图谱与统计、`backlinks` 查某 `id` 的反向链接、`digest` 看链接统计、`render` 出可读文本；不存在的目标是 `broken`，不算边，自引用跳过 |
| `pdsh_runbook {action?, root?, id?, text?, summary?, status?, steps?, note?, minHits?}` | 失败→runbook 沉淀（默认关，`runbookEnabled`）：`capture` 记一次失败并按指纹累计，`find` 按同类失败指纹找已沉淀解法，`list`/`get` 看待办与已验证条目（落 `.pdsh/runbooks/`），`update` 把 `draft` 标成 `verified`/`retired` 或补步骤/备注，`ingest` 从过程时间线回补失败记录（按游标幂等），`delete` 删除条目。同一失败指纹累计到 `runbookMinHits` 才自动沉淀一条排错条目 |
| `pdsh_ui_studio {action?, root?, spec?, html?, render?, dom?, target?, host?, port?}` | **能力增强：大模型 UI 制作与验证**（默认关，默认不截图）：把结构化 JSON 规格交给确定性代码渲染成**目标框架源码**（`render` = `html` 默认 / `qml` Qt Quick / `flutter` Dart / `tkinter` Python，同一份规格出多端），再用结构化规则与可选 DOM/a11y 探针验证。只有 `html` 目标在 `dom=true` 时才经 CDP 求值真实 DOM/a11y，仍然不截图。`build` 生成并校验、`verify` 只验证已有 HTML/spec、`status` 看配置；`dom=true` 才经 CDP 连本机已开浏览器做真实 DOM/a11y 求值，仍然不截图。规格 `{title?, lang?, theme?, viewport?, nodes:[{tag,text?,attrs?,style?,children?}]}`；检查含重复 id、button/input 标签、img alt、链接协议、标题层级、对比度、点击目标与视口适配 |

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
- **普通目录（没有 git）→ 先 `git init` + 一个空提交，再接管**（提交用 `PowerDSH <pdsh@localhost>` 身份，不依赖全局 git 配置）
- 已有仓库但还没有提交 → 补一个空提交再接管

会刻意跳过的：盘根、用户 home、系统临时目录，以及 DSH 自己的 `deepseek-harness-default-workspace`（公共工作区）。想彻底关掉：项目配置里 `autoAuthorize: false`。测试里用 `PDSH_ALLOW_TEMP_ADOPT=1` 才能接管临时目录。

### 记忆从哪来

每轮结束把**这一轮的对话正文**追加到 `.pdsh/journal/<日期>-<任务>.md`：用户/助手文本保留，工具只记名字（去重、最多 12 个），推理块丢弃，单轮上限 `journalTurnMaxChars`（默认 4000 字符，超出截断并标注原文长度）。子智能体的会话不落盘——那是工作细节，不是项目记忆。任务收尾时流水与新节点在同一个提交里处理，流水随即删除。

**蒸馏的两个来源**：默认由主模型在 `pdsh_task_done` 里给出节点（零额外计费）；如果打开 `distillWithLlm`，且收尾时**没给节点**，插件会拿这份流水调一次模型蒸馏（provider/model 取当前会话的 `requestContext()`，输出只接受中文 JSON 数组，最多 `distillMaxNodes` 条，失败自动回落到单条兜底节点并记 warning）。

### 界面（面向人）

- 右侧栏 **PowerDSH 面板**：一个标签、两个视图。上方「看板 / 会议室」切换；看板：检索、看节点、编辑保存、重建索引、索引健康检查，有多个已授权项目时标题旁是**项目切换**（选择即换库，刷新保持当前选择）。
- 右侧栏 **会议室**（只读）：会议列表（进行中/已结束、发言/决议/行动项计数）+ 一场的参与者（标注「子智能体」/「自演」）、发言时间线、决议、行动项与结论。开会与收敛走 `pdsh_meeting` 工具，面板负责回看。
- 右侧栏 **按任务分组**：清单视图里可切「按任务分组 / 平铺」，同一 `task` 的节点归一组，组头显示条数，点击折叠；手写记忆归「未分任务」并排在最后。
- 右侧栏 **导出**：把整库记忆写成一份 markdown（`.pdsh/exports/<日期>-memory.md`，最多 500 条）并提交到 `PowerDSH` 分支——可分享、可 grep、可 diff。
- 右侧栏 **关系图**：「清单 / 关系图」切换。边 = 同一任务或共享标签（同任务实线；共享标签虚线，越粗代表共享越多）；节点半径随度数增长、同任务同色；点节点进正文详情。布局用节点 id 播种，同样数据每次画出来是同一张图。
- 输入框左下 **PowerDSH 开关**：只对当前会话生效（`~/.dsh/powerdsh/sessions.json`）。
- 输入框下方 **状态条**：任务/分支/上下文压力条/续推状态（`续推待命` = 没有活动任务、`续推待投递` = 宿主已排队等页面投递、`续推 N` = 本轮第 N 次；悬停看宿主给的 `lastReason`）。
- 看板顶部 **续推计数**：`续推 x 排队 / y 投递 / z 跳过 · 最后原因`——「开关开着却不续推」现在能直接看出卡在哪。
- **设置 → PowerDSH**：显示当前自动接管到的项目与已授权列表；开关有「自动接管工作区 / 自动提交 / 注入目录 / 子智能体注入 / 记录对话 / 蒸馏 / 到线压缩」以及注入上限。**没有手动填路径授权那一行了**——工作区进来就接管。

### 配置（`<项目>/.pdsh/config.json`）

配置分三层合并：`DEFAULT_CONFIG`（host/core.js）← **全局默认**（`~/.dsh/powerdsh/config.json`，设置页「配置作用域 → 全局默认」写入，对所有项目生效）← **项目覆盖**（`.pdsh/config.json`，只存显式改过的键）。全局层不下发 `enabled` / `autoAuthorize` / `backupDir` / `backupPluginNames`（每个仓库自己的事实）；项目里显式设置过的键始终以项目为准。

| 字段 | 默认 | 说明 |
|---|---|---|
| `injectEnabled` | `true` | 把记忆目录注入系统上下文 |
| `injectTokenCap` | `2400` | 注入预算（低于 200 会被忽略） |
| `injectCompact` | `true` | 注入段极致压缩：目录只留 id + 标题 + 截断摘要，前言压成两行；**id 已由标题生成时不再重复标题**（实测目录从 4001 → 3235 字符，省 19%）；细节仍可 `pdsh_memory_search` 检索 |
| `injectSlim` | `true` | 目录瘦身：同标题（忽略日期前缀）只留最新一条，再按上限截断。只跟节点集合有关，不跟提问有关，所以前缀不会每轮漂 |
| `injectMaxEntries` | `40` | 目录最多列多少条（去重后再截断） |
| `consolidateMinGroup` | `3` | 巩固阈值：同一个 tag 下至少几条才值得再蒸馏成一条（少于这个数说明还没堆积） |
| `autoConsolidate` | `true` | **记忆自动合并**（记忆机制本身，不在「附加功能」）：存完记忆后把主题关联的小点再蒸馏成一条大点——旧小点标 `superseded` 仍可追溯，默认检索与注入只回大点。总开关 |
| `autoConsolidateMinGroup` | `3` | 一个关联主题至少几条现行小点才值得合并成大点 |
| `autoConsolidateThreshold` | `0.15` | 主题关联阈值：按标题/摘要/标签的 TF-IDF 关联度 + 共享稀有锚点词判定；越高越严格 |
| `autoConsolidateMaxGroups` | `4` | 单次自动合并最多处理几组，防一次压太多 |
| `autoConsolidateUseModel` | `false` | 是否额外跑一次模型做语义重写（只许压缩、逐行回查，过不了退回机械路径）；默认关 = 零模型调用 |
| `writeDedupeThreshold` | `0.7` | 写入时查重：新蒸馏节点与现存节点标题相似度 ≥ 这个值就**改写旧节点**（id 不变、新证据接在前面），不新建；`0` = 关 |
| `requireDistinctNode` | `true` | 创作闸（默认开）：收尾必须至少留一条**首次结论**（不与现存节点同题）；空任务、全是复述旧节点或兜底节点都拒绝收尾（不提交、不关任务）。所以「开个空任务再收尾蒸馏」不再能落节点——要记东西用 `pdsh_distill`；设 `false` 才回到旧行为 |
| `conflictCheck` | `true` | 顺应：收尾时检查新节点与旧结论是否「同一件事、相反说法」，命中就两边都撤出注入目录等裁决 |
| `blindSpots` | `true` | 元认知：把「只有一条 / 长期没新证据 / 旧结论被推翻没替代」的 tag 压成一行注入；没有盲区时不占预算 |
| `blindSpotDays` | `90` | 超过这么多天没有新证据的 tag 算「可能过时」 |
| `injectSummaryChars` | `32` | 目录里每条摘要截断到多少字符；越短越省，正文始终能用 `pdsh_memory_get` 取回（48→32 实测再省 14.6%） |
| `continueDedupeMs` | `60000` | 续推去重窗口：同一 `taskId` 刚投递过就不重复排队（重复投递 = 重复跑一轮 = 重复付钱） |
| `compactCheckpoint` | `true` | 到线压缩后把摘要落成一条 checkpoint 记忆节点：折叠掉的上下文靠检索想起来，不用回头重读。同一天同一任务重压覆盖同一条 |
| `smsHome` | `（空）` | SMS 家目录：技能包写到 `<smsHome>/skills`。留空则读 `env SMS_HOME`，再退到 `%LOCALAPPDATA%/SMS`（Windows）或 `~/.sms` |
| `dedupeReads` | `true` | 去重读护栏：同一轮里重复读同一文件/同一网页直接回上次结果（轮次结束清空，不会跨轮给陈旧内容） |
| `memoryBranchLocalOnly` | `true` | 记忆分支只在本机：授权时自动装 pre-push 钩子，`pdsh_git` 的 push/pull 拒推拒拉记忆分支；手敲 `git push` 推记忆分支也会被拦 |
| `injectInSubagents` | `false` | 子智能体也注入（默认不，省 token） |
| `autoCommit` | `true` | 每轮结束快照到 `PowerDSH` |
| `orchestrate` | `true` | 注入编排规则 |
| `autoContinue` | `true` | 自动续推（面板上唯一的续推开关）：一轮结束后按**续推概率**判定，证据足够才排一条续推指令；页面**只在输入框为空且空闲**时投递 |
| `autoContinueMaxRounds` | `8` | 自动续推轮次上限 |
| `autoContinueWithoutTask` | `true` | 兼容字段：以前用来「没开任务时也续推」，现在判定改由续推概率负责，面板不再显示这个开关（配置仍被接受，不影响判定） |
| `autoTaskOnContinue` | `true` | 新话题自动开任务：真实用户指令与上一轮用户指令零分词重合（且当前无活动任务、已见过至少两轮）时，自动用这条指令当 goal 开任务并切进 worktree，随后照常续推让它进行下去。不需要手动 `pdsh_task_start`；关掉退回旧行为 |
| `autoCloseTask` | `true` | 自动收尾：任务还开着、这一轮干净结束且模型明确说「没有待办了」时，自动让它调 `pdsh_task_done` 把任务关掉（蒸馏+提交），不再把任务永久挂着。与 `autoTaskOnContinue` 成对：能自动开就能自动关。同一任务只问一次；关掉退回旧行为（任务挂着等手动收尾） |
| `continueQueueMaxAgeMs` | `86400000` | 排队等页面投递的续推指令最长留多久（毫秒）。超过 TTL（2 分钟）没人投递的指令不再静默丢弃，而是转成「续推待确认」等你点头；再超过这条上限才真的丢掉。队列落盘在 `<DSH_HOME>/powerdsh/continue-queue.json`，关页面、重启宿主都能接上 |
| `reflectEnabled` | `true` | **反思**：一轮结束时判定这一轮是不是"没把用户的事办完"（结尾抛疑问 / 这一轮异常结束） |
| `reflectForceContinue` | `true` | 判定没办完就**无视"等你回答"与轮次闸门**强制续推；决策卡（`ask_user_question`）除外 |
| `reflectDistill` | `true` | 判定没办完就把**这一轮**的流水蒸馏成记忆节点。默认先从这一轮里**机械抽取**行动事实（文件/命令/错误/结论），捞够就**不调模型**；只有捞不出事实的轮次才调一次模型摘要（模型不可用时回落成一条机械节点） |
| `distillMechanicalFirst` | `true` | 蒸馏先做**确定性结构化抽取**（改了哪些文件、跑了哪些命令、踩了什么错、定下什么结论，正则就捞得出来）：**反思蒸馏**（每轮）与**到线蒸馏**（整份流水）都是捞够 `distillMinFacts` 条就不再调模型；关掉就退回模型摘要 |
| `distillMinFacts` | `2` | 机械抽取至少要捞出几条**行动事实**（文件/命令/错误/结论各算一条）才够格替代模型调用；少于这个数就升级到模型摘要 |
| `reflectMaxRounds` | `12` | 反思续推的熔断：**只数「事没办完」的连续链条**。连续 N 轮没办完就停下留决策卡（不静默停）；**事办完的那一轮（`completed`）打破链条，熔断重新从 0 起**——一个已完成的会话不会把 12 轮烧完 |
| `reflectPromise` | `true` | 「只给了建议/待办却一件没做」也算没办完（已经动过手的轮次里出现「下一步」是回顾，不算） |
| `qualityCommand` | `（空）` | 每轮结束时跑项目自己的**自检命令**（例如 `npm test`）：红了就是「没办完」，带着失败输出的尾巴强制续推；绿了不拦。默认空 = 关（启发式判据照旧，但机器判据更可信） |
| `qualityTimeoutMs` | `300000` | 自检命令的超时（毫秒）；超时按失败处理 |
| `qualityOnlyWhenTask` | `true` | 只在**有活动任务**时才跑自检（纯问答不跑，省下每轮十几秒）；设 `false` 回到每轮都跑 |
| `relayRules` | `true` | 注入规则（`.pdsh/rules/*.md` 目录 + 老的单文件 `.pdsh/rules.md` + 模式级 `rules-<mode>/`），超预算按行截断；缺文件不占预算 |
| `rulesTokens` | `900` | 规则合并后的 token 预算 |
| `craftPrompts` | `true` | Agent 手艺提示词总闸：`prompts/xqc/` + `prompts/poteto/` 共 68 份 SKILL.md 保留完整原文；注入段**只给索引片段**（name + 一句 description）。开关开的组，注入段末尾明确指引模型用 `pdsh_file` 读该组完整原文（索引里的 name 就是文件名）。施压强度压在**任何**目标上，不止许愿编程 |
| `craftXqc` / `craftPoteto` | `true` / `true` | 逐人开关（设置页「附加功能」）：开=注入那个人的索引 + 读取原文指引，关=不注入 |
| `meetingEnforce` | `false` | **强制使用会议室**（设置页「附加功能」）：开=注入硬性流程段——规划/取舍/重大动作先 `pdsh_multimind` / `pdsh_meeting` 开会收敛，行动项 `pdsh_ticket` 派单并走完状态机，未收尾的会议与工单不算收尾；一句话小活除外 |
| `craftCapTokens` | `2400` | 索引片段的 token 预算（65 条索引约 2332 tokens，全进不截断；全文不常驻，由模型按指引 `pdsh_file` 读） |
| `workflows` | `true` | 注入工作流索引（`.pdsh/workflows/*.md` 的名字 + 一行说明）；正文按需 `pdsh_workflow` 取 |
| `globalMemory` | `true` | 注入全局记忆 `~/.dsh/powerdsh/nodes`（跨项目经验，与项目记忆分开算预算） |
| `globalMemoryTokens` | `800` | 全局记忆的 token 预算 |
| `globalDistill` | `true` | 允许 `pdsh_global_distill` 往全局记忆写节点 |
| `relayTodos` | `true` | 待办接力：把上次 `todo_write` 未完成的条目注入，压缩/重启后接着做 |
| `scopeDeclare` | `true` | 任务性质声明：声明授权范围内的本地工程任务，减少空泛拒答（不削弱真实安全边界） |
| `leanThinking` | `true` | 简化思考：注入「有结论就停、不重复论证、不空转」的段（纯提示，不调模型） |
| `leanOutput` | `true` | 全天省流：每一轮都注入精简输出段（去寒暄、技术内容原样、安全确认不压），并在本地台账计量省下的 token 与人民币（不联网、不调模型） |
| `codingMode` | `true` | 编程省 token：注入「先定位再切片、只写最小 patch」的硬规则，并启用 `pdsh_code_map` / `pdsh_code_slice` 的用量记账；纯离线 |
| `computerMode` | `true` | 桌面/computer use 护栏：装了桌面插件才注入约 100 tokens 的短规则，最近 45 分钟有桌面活动才展开成完整段；没有桌面任务时一个 token 都不花 |
| `computerBudget` | `40` | 一段桌面任务允许的截图张数；超出先问人，不自动续 |
| `soundEnabled` | `true` | 提示音总开关：需要你注意时响一声（一轮回复完成、决策卡/续推确认、任务收尾、出错）。逐事件勾选、内置音效、自定义音频与音量存在浏览器本地，不走项目配置 |
| `soundPreset` | `chime` | 内置音效：`chime` / `bell` / `click` / `pop` / `custom`（用浏览器里上传的自定义音频）/ `none`。合成音走 Web Audio，不打包音频文件 |
| `soundVolume` | `0.5` | 提示音音量 `0..1`（0 静音）。内置合成音与自定义音频都按它播放 |
| `customPrompt` | `true` | 用户自定义提示词注入开关：项目 `.pdsh/prompt.md` + 全局 `~/.dsh/powerdsh/prompt.md` 合并成 `powerdsh:custom` 段；没有文件时空字符串 |
| `customPromptTokens` | `3000` | 自定义指令每级的 token 预算；超了按行截断并标注 |
| `mode` | `（空）` | 当前模式名，对应 `.pdsh/modes/<name>.md`（frontmatter 的角色定义 + 参数 + 工具白名单） |
| `modePromptTokens` | `600` | 模式角色定义的 token 预算 |
| `modelTemperature` | `（空）` | 会话 temperature（0..2）；空 = 不覆盖。模式里的同名参数优先 |
| `modelTopP` | `（空）` | 会话 topP（0..1）；空 = 不覆盖 |
| `modelMaxTokens` | `0` | 会话 maxTokens（>=64）；0 = 不覆盖 |
| `modelReasoningEffort` | `（空）` | 推理档位（宿主认的档位名）；空 = 不覆盖 |
| `codeMapMaxChars` | `6000` | 仓库地图单次返回上限（字符）；超出截断并提示用 slice 看具体文件 |
| `codeSliceMaxChars` | `4000` | 符号切片单次返回上限（字符） |
| `peakCostMode` | `false` | 可选：按 DeepSeek 峰谷档位细分省流（北京时间工作日 09:00–12:00 / 14:00–18:00 高峰 ×2）；默认关，省 token 是常态 |
| `peakWeekendValley` | `true` | 只在 `peakCostMode` 打开时有意义：周末全天按谷价 |
| `autoAuthorize` | `true` | 进入工作区就自动接管为项目（无 git 也会 init）；关掉则退回手动授权 |
| `journalTurns` | `true` | 每轮结束把对话正文追加到任务流水（关掉就只留 `pdsh_journal_note` 的手写记录） |
| `journalTurnMaxChars` | `4000` | 单轮记录上限，超出截断并标注原文长度 |
| `distillWithLlm` | `false` | `pdsh_task_done` 没给节点时，用 `ctx.llm` 读流水自动蒸馏（**一次任务一次模型调用**，默认关） |
| `distillMaxNodes` | `4` | 自动蒸馏的节点数上限 |
| `auxProvider` / `auxModel` | `（空）` / `（空）` | 插件**自己发起**的模型调用（反思蒸馏 / 到线蒸馏 / 压缩摘要）单独走哪条路由：两个都填（例如免费模型 hub）就不占用会话主体的贵模型；留空跟着当前会话。只填一个不算，退回会话路由 |
| `compactAtPressure` | `0.5` | 上下文压力 ≥ 这个值就在轮次结束/轮次开始时尝试压缩（`0` 关掉）。宿主有 `ctx.compaction` 就用它；没有则由插件自己压（`selfCompaction`，见下） |
| `compactDistill` | `true` | 到线时是否先蒸馏（**不受 `distillWithLlm` 限制**：到线就是为了先保住事实）。默认机械抽取、不花模型调用；连这步都不要才关掉 |
| `selfCompaction` | `true` | 宿主没有 `ctx.compaction` 时**由 PowerDSH 自己折叠会话**（协议与官方后端一致）；关掉就只蒸馏不压缩 |
| `compactionRetainTail` / `compactionMinNodes` | `24` / `12` | 保留尾部多少个事件、至少折叠多少个才值得一次模型调用 |
| `compactMechanicalFirst` | `true` | 到线压缩用**确定性摘要**（从被折叠的历史里机械抽出用户诉求/文件/命令/错误/结论，再带区间首尾原文），**不调模型**；关掉才用模型摘要（模型失败时仍回落同一份机械摘要） |
| `fetchMaxChars` / `downloadMaxBytes` | 6000 / 50MB | 抓取与下载上限 |
| `systemGuard` | `true` | 系统负载护栏：机器忙/过载时暂停自动续推、限制并发命令与桌面操作、往系统提示注入一句「一次只做一件事」；读不到系统指标（非 Linux / `/proc` 缺失）一律放行，不影响功能 |
| `systemGuardLoadPerCpu` | `1.5` | 每核 1 分钟负载线：只在**可用内存也已吃紧**时作为加重项参与，不单独触发限流（CPU 满但内存充裕 = 跑得慢，不是快挂了） |
| `systemGuardMemFreeRatio` | `0.12` | **内存主导**：可用内存低于此占比判「忙」，低于一半判「过载」。这是唯一能独立触发限流的指标；读不到就 fail-open |
| `systemGuardPsiAvg10` | `40` | PSI（CPU / 内存 / IO `some avg10`）线，同为加重项；仅 Linux 有。本机 IO PSI 常年 50–70%，所以它不能单独拦 |
| `systemGuardMaxExec` / `systemGuardMaxDesktop` | `2` / `1` | **每工作区**的并发配额（不是全局总量）；忙时各降到 1，过载降到 0（拒绝） |
| `systemGuardMaxExecGlobal` / `systemGuardMaxDesktopGlobal` | `6` / `3` | 跨工作区的总并发封顶：总上限随活跃工作区数增长，但不超过这里，工作区再多也不会把机器叠爆 |
| `systemGuardWaitMs` | `20000` | 拿不到并发槽时先轮询等这么久再拒（立刻拒会打断正在推进的任务） |
| `systemGuardDeferRetryMs` / `systemGuardDeferMaxWaitMs` | `30000` / `600000` | 系统忙时自动续推改为**推迟重试**的间隔与总预算——忙只是晚一会儿，不是不做了 |
| `execIsolate` | `true` | `pdsh_run` 子进程隔离：放进独立 systemd user scope（Linux）。不隔离时子进程继承 DSH 自己的 scope，而该 scope `OOMPolicy=stop`——其中任何一个进程被内核 OOM 杀掉，systemd 会停掉整个 scope（宿主被连坐）。无 systemd / 无 user bus / 非 Linux 自动 fail-open |
| `execMemoryMaxMb` | `4096` | 隔离 scope 的内存硬限（MB）；`0` = 不设。超限由内核在该 scope 内动手（SIGKILL），不拖垮整台机器 |
| `execMemorySwapMaxMb` | `0` | 隔离 scope 的 swap 硬限（MB）；`0` = 不许用 swap（配合 MemoryMax 才能让超限立刻 OOM 在子进程身上） |
| `repeatGuard` | `true` | **重复输出 / 重复思考熔断**：模型在一次生成内部复读同一段文字时，在流式阶段就掐断这一轮（`agent.cancel` 带 hook 原因），并排一条「不复述、直接给结论」的恢复轮次；这一轮不蒸馏、不叠普通续推 |
| `repeatOutputMinRepeats` / `repeatOutputMinUnit` / `repeatOutputPeriodMax` | `4` / `2` / `120` | 输出复读判据：同一单元至少连续重复几次、单元最短多少字符、周期上限多少字符（超出就不是复读，是正常长文）；纯单字符数字/标点（如构建号 `00-0000000000`）与纯标点结构单元（Markdown 表格分隔行 `\|---\|`、`------`）永远不会当复读单元 |
| 配置作用域 | 项目级 | 配置写在 `<项目>/.pdsh/config.json`；任务 worktree 共享主项目的配置（worktree 里的 `.pdsh/config.json` 是旧快照，读写都归一到主项目根），所以设置页改一次在该项目的所有会话里生效。多会话/多项目并存时每个会话用自己的阈值，不会互相覆盖 |
| `repeatThinkingMinRepeats` / `repeatThinkingMinUnit` / `repeatThinkingPeriodMax` | `5` / `6` / `240` | 思考复读判据（阈值比输出宽：思维链里反复引用同一结论是合理的，不能误杀） |
| `repeatWindowChars` | `4096` | 两个通道各自留多长的尾部做判据（字符）；只留尾部是为了不误伤正文中间的合理重复 |
| `repeatThinkingMaxChars` | `0`（关） | 单次尝试的思考字符上限，超限直接熔断；默认关（长而有意义的推理不该被长度误杀） |
| `repeatRecoveryMaxRounds` | `3` | 熔断后最多恢复几轮（0 = 不再恢复）；**模型恢复正常输出后计数归零**，所以它只是单次连续复读的预算 |
| `timelineEnabled` | `true` | 过程时间线（`.pdsh/timeline.jsonl`）：只追加、脱敏、2000 行上限，补上 journal 收尾即删丢掉的过程 |
| `digestEnabled` | `false` | 定时项目摘要总开关；关掉仍可手动 `pdsh_digest {action:"build"/"save"}` |
| `digestIntervalMs` | `86400000` | 定时摘要的最短间隔（毫秒，默认 24 小时） |
| `digestWindowDays` | `7` | 项目摘要覆盖的天数 |
| `regressionEnabled` | `false` | 自动回归闭环总开关（**人在回路旁**）：人设目标/满意判据、随时叫停、僵局提卡，模型自己跑判据→修正→再跑，不逐轮要人确认 |
| `regressionCommand` | `（空）` | 满意判据命令（如 `npm test`）；空 = 没有机器判据 |
| `regressionMaxRounds` | `8` | 最大自动轮次，到线停下交卡 |
| `regressionNoProgressRounds` | `3` | 连续这么多轮无进展即停 |
| `regressionSameSignatureRounds` | `3` | 判据反复红在同一处达到这个次数即停 |
| `regressionConsecutiveGreen` | `2` | 连续这么多轮全绿且无未修项即收敛（`verified`） |
| `regressionTimeoutMs` | `120000` | 单轮判据超时（毫秒） |
| `budgetMaxTokens` / `budgetMaxCalls` / `budgetMaxYuan` | `0` / `0` / `0` | 本轮 token / 模型调用 / 估算金额三条预算线；`0` = 该条不设限（默认全关），任一条到线即 `stop:true` 并产决策卡 |
| `runbookEnabled` | `false` | 失败→runbook 自动沉淀总开关 |
| `runbookMinHits` | `2` | 同一失败指纹累计到这个次数才自动沉淀一条排错条目 |
| `uiStudioEnabled` | `false` | 能力增强总开关（设置页「能力增强 → 大模型 UI 制作与验证」）：结构化 JSON 规格 → 确定性代码渲染（HTML / QML / Flutter / Tkinter）→ 结构化 + DOM/a11y 验证，默认不截图 |
| `uiStudioDom` | `false` | 是否经 CDP 做真实 DOM/a11y 求值（仍然不截图）；关 = 只跑离线静态验证 |
| `uiStudioRuntime` | `false` | 运行时校验：把生成的源码真跑一遍目标工具链（QML→qmllint+PyQt6 无头加载、Tkinter→py_compile、Flutter→dart analyze）；缺工具报 `unavailable`，默认关 = 零外部进程 |
| `uiStudioAesthetic` | `true` | 审美增强（融合 18 份开源 UI 设计优化 skill，索引 `prompts/ui-design/INDEX.md`）：注入设计指引并识别 AI 模板脸与 Web Interface Guidelines 反模式，只提醒不拦；正文在 `prompts/ui-design/*.md` |
| `linksEnabled` | `true` | 记忆双向链接（`[[节点id]]` 显式引用）；只读，不进注入目录 |

### 重复输出 / 重复思考熔断：让模型别在自己身上转圈

「模型卡在原地」有两种形态，工具护栏只管得了第一种：

- **反复做同一件事**（同一条命令重发几十次、同一文件反复读）→ `pdsh_run` 的跳出护栏按命令指纹拦。
- **在一次生成内部复读**（答着答着开始把同一段话重复 N 遍；或思维链绕进同一段推演出不来）→ 工具还没被调用，**任何工具层护栏都拦不住**。

第二种只能用流式判据：盯 `agent/assistant-stream` 的增量，判定**尾部是同一个单元连续重复**（输出 4 次 / 思考 5 次，且思考的单元门槛更高），就 `agent.cancel({kind:'hook'})` 中止这一轮生成——不删持久日志，只是不再为复读的垃圾继续计费。

熔断之后不是沉默，而是**排一条恢复指令**：禁止复述上一轮的任何句子，先把已想清楚的部分作为结论输出，思维链要短、绕圈就立刻停笔。同一条会话最多恢复 `repeatRecoveryMaxRounds` 次（默认 3，可自定义，0 = 不再恢复），用完就停（不让熔断本身变成新的循环）。**模型恢复正常输出（有实际文字、且这一轮不是被取消/出错）后计数归零**，下一次真复读又能拿到完整预算——一次偶发复读不会把后续的恢复额度烧光。

长思考的思维链崩溃（模型在没有可用工具时开始编造工具名、陷入符号复读）另有一层防护：注入的「思维链防塌」段要求**工具不可用就直说缺什么、不要猜名字硬编调用**，并给思维链一个硬性长度上限——写到上限必须收敛成结论输出。

### 防止 DSH 把系统拖到假死/卡顿

这条链上的每一环都是**本地、离线、零模型调用**的：

- **系统负载护栏**（`host/guard.js`）：`/proc/loadavg` + `MemAvailable` + PSI 采样（3 秒 TTL），判 `none/soft/hard`。**内存主导**——只有可用内存能独立触发限流，负载与 PSI 只在内存已吃紧时加重；忙时自动续推**推迟重试**（不是丢掉）、并发按工作区配额放行、桌面操作串行；过载时新命令与截图直接拒绝并回报当前负载。并发槽带租约回收，一次没走到 `finally` 的调用不会永久占住槽。面板「设置 → 系统负载保护」可开关、调阈值、看当前负载与在跑的槽位。
- **超时不再干等**：`pdsh_run` 超时后杀**整个进程组**（POSIX `detached` + `process.kill(-pid)`，Windows `taskkill /T /F`）并立即返回，不再等 `close`——子进程或孙进程装死时，老写法会让工具调用永久挂住，最像「DSH 把系统卡死」。
- **子进程隔离 + 内存硬限**（Linux）：`pdsh_run` 的子进程默认放进**独立的 systemd user scope**（`systemd-run --user --scope -p MemoryMax=4096M -p MemorySwapMax=0`），不再继承 DSH 自己的 scope。原因是一次真实事故：DSH 的 scope `OOMPolicy=stop`，其中任何一个进程（当时是会话里 `nohup` 起的嘉立创EDA）被内核 OOM 杀掉，systemd 就会停掉**整个 scope**，宿主 DSH 一起被连坐终止。隔离后 OOM 只影响那个子进程；`MemoryMax` 再把它的内存封顶，超限时由内核在它身上动手。没有 systemd / 没有 user bus / 非 Linux 时自动 **fail-open**（照旧直接 spawn）；`execIsolate` / `execMemoryMaxMb` / `execMemorySwapMaxMb` 可关可调。注意 `systemd-run` 会展开 argv 里的 `$VAR`，参数里的 `$` 已按它的规则转义成 `$$`。
- **面板轮询去重与降频**：飞行中的同 URL 请求复用同一个 promise（设置页/底栏/续推投递器三处同时问 state，原来每次跑 6 个 git 子进程 + 若干文件读）；页面隐藏时轮询间隔放大（state 2s→15s、dock 15s→60s、续推 3s→15s），后台 tab 不再空转烧 CPU。
- 上面的 `qualityCommand` / 自检、`reflectMaxRounds` 熔断、`continueDedupeMs` 续推去重也在各自环节挡住「一轮接一轮空转」。

- **省调用账本**：`/pdsh/api?action=state` 的 `stats` 段给"最近 7 天省下的模型调用、机械产出占比、续推投递成功率"。计数器是进程内只涨的，插件在每轮结束时取**差值**累加到 `<DSH_HOME>/powerdsh/stats.json` 当天的桶（只留 60 天），所以重启不清零；设置页顶部直接显示这三个数。没数据时比率是 `null` 而不是假的 0%。

## 编程省 token（离线，默认开）

编程最贵的动作是「把整个文件读进上下文」。两个离线工具把它拆成更便宜的步骤：

- `pdsh_code_map`：扫出路径 + 顶层符号与行号（JS/TS/Python），默认 **delta**——第二次起只报上次以来变化的文件，未变的复用快照（`${DSH_HOME}/powerdsh/code-maps/`），不再读盘。
- `pdsh_code_slice {file, symbol}`：只取那个符号到下一个顶层符号之间的内容，附文件符号表与总行数；返回里带 `savedTokens`（按整文件反事实算），会累加进省流账本的 `codeSavedTokens`。
- 配套规则（`powerdsh:coding` 段）：先地图/`grep` 定位再切片、只写最小 patch、命令接 `2>&1 | tail -30`、同一文件不重复读、改完只报改了哪些文件与验证结果。
- 新建文件与确实要通读的大文件仍走普通读写：这两类没法靠切片省。

## 峰谷省流与搜索省 token（全部离线）

借鉴同类项目的做法，但**不联网、不调远端模型**：

- **峰谷判定**（`dsh-peak-cost-mode`）：北京时间周一至周五 `09:00–12:00` / `14:00–18:00` 为高峰（单价 ×2），周末全天谷价。高峰期往系统提示注入「高峰省流」段——去掉寒暄与铺垫，但代码、命令、路径、报错原文、数字一律原样保留，安全警告与不可逆操作确认不许压。
- **反事实记账**（同上学来的口径）：每轮按 `estimateTokens(回复)` 与压缩率 `0.35` 估算"不开省流会多花多少 token"，按低谷输出价折算人民币（高峰 ×2），落 `${DSH_HOME}/powerdsh/cost.json`，按北京日期分桶留 60 天。面板显示当前档位与今日省下。
- **搜索省 token**（`dsh-union-search`）：同一 URL 5 分钟内不重复抓取（`pdsh_fetch` 自带 LRU，命中时返回带 `cached: true`）；提示里固定五条纪律——缓存优先、只要片段、单条摘录 ≤300 字符、不支持翻页就直说、同一段指导一轮只写一次。
- **压缩使用确定性机械摘要**：`billion-context` 的语义压缩要模型调用，与"不依赖远端模型"冲突，所以只吸收它的口径：事实优先、超预算从尾截断、先排版再压缩。
- **跑的是哪版**：`/pdsh/api?action=state` 返回 `boot: { startedAt, pid, commit, branch, root }`——`host/` 不热重载，这一项直接回答「现在的进程是不是刚改的那版」，不用再去比进程启动时间和提交时间。

## 计算机使用（computer use，默认开）

桌面自动化能力由 `dsh-codex-style-computer-use` 提供（`computer_*` 工具 + `computer-use` 技能）。PowerDSH 不重造驱动，只补**省 token 与安全闸门**（`host/computer.js`，纯离线、不驱动桌面）。

**平台边界**：PowerDSH 自带的 `pdsh_desktop` / `pdsh_vision` 桌面驱动**仅 Linux**（KDE Wayland：KWin + EIS/libei + AT-SPI）。Windows / macOS 上这些工具入口直接 early-return `unsupported`，不会 spawn 驱动；Windows 上改用 `pdsh_run`（pwsh/CLI）、CDP 文本（`pdsh_run.browser` 的 list/eval）与文件系统工具完成同类工作。`dsh-codex-style-computer-use` 的 provider 在 Linux/Windows 上另算（其 bundle 声明的平台以自身为准）。

**操作优先级：脚本 > 静默 > 抢占，抢占必须请示**。三者都走提示层闸门：`invoke`（AT-SPI 动作）是脚本，不占用户鼠标键盘；截图/OCR 静默，不碰前台；`click/key/type/activate` 与含坐标步的 `steps` 会抢前台/接管输入，除 `confirm:true` 还须先请示用户、带 `userApproved:true`（未带返回 `needsUserApproval`，绝不偷偷抢）。浏览器 `activate` 同理。

- **便宜阶梯**：`pdsh_computer {action:"plan", goal:"…"}` 给一段桌面任务开预算，返回从「不花钱的文本」到「花钱的像素」的顺序——UIA/控件树 → OCR → 一次规划 → 单张截图 → 连续动作 → 文本回读验证；`hasUia:false` / `hasOcr:false` 会把对应步骤去掉。
- **像素计价**：截图按 `像素 / 750` 估算 token（`1920×1080 ≈ 2765`，`3840×2160 ≈ 11060`），结果一律标 `estimated`——不同 provider 折算不同，不当账单用。`plan` 同时给「计划 3 张」与「最坏满预算」两档。
- **预算台账**：`.pdsh/computer.json` 记每次运行的张数、token 与状态（`pdsh_computer {action:"note"}`，`kind` 取 `uia|ocr|action|screenshot|done|abort`）。**没先 `plan` 的截图也会隐式开一段**，免得预算外漏；超预算先问人。
- **注入按需**：系统提示新增 `powerdsh:computer` 段——profile 里装了桌面插件才注入约 100 tokens 的短规则；最近 45 分钟内有过桌面活动，才展开成带「本次截图 n/40」的完整段；**没有桌面任务时这一段是空字符串**。
- **面板看得见**：底栏在有桌面运行时显示「桌面 3/12 截图 ≈ 8.3k tok」，超预算变红；设置页有「桌面省 token」开关与「桌面截图预算」（落项目配置 `computerMode` / `computerBudget`）。
- **审批口径的坑**：桌面插件的 `automationMode=standard` 在「审批策略 = never」（`danger-full-access` 预设就是）下**会拒绝执行**而不是弹卡——全权访问不等于审批。要么在它的设置里显式选 `autonomous`（高风险仍会问，并在 `$DSH_HOME/data/computer-use/policy.jsonl` 记 `escalated:"full-access"`），要么换带审批的策略。这是它 `cordis.patch.yml` 里写明的行为，不是 PowerDSH 的开关。

## Linux 桌面驱动（pdsh_desktop）+ 视觉层（pdsh_vision）

PowerDSH 自带 Linux 桌面能力，不依赖第三方插件（`host/linux-desktop.js` + `host/linux-desktop.py` + `host/linux-desktop-input.py` + `host/vision.js` + `host/vision.py`）。视觉与动作已分离：`pdsh_vision` 只管看，`pdsh_desktop` 只管动，`pdsh_computer` 只管预算。

- **能力探测**：`pdsh_desktop {action:"probe"}` 报 KWin / EIS / libei / AT-SPI / spectacle 是否就绪；典型 KDE Plasma Wayland 环境下 `kwin-eis+libei` 输入、`atspi` 控件树、`spectacle` 截图全部可用。
- **窗口**：KWin scripting（D-Bus）列窗口 internalId / 标题 / WM_CLASS / PID / 逻辑几何 / 最小化 / 激活 / **虚拟桌面编号 `desktop`**（0 = 所有桌面可见）；`activate` / `close` / `minimize` 按 id 或标题子串。
- **控件树**：AT-SPI（python3-gi）按应用名读角色 / 名称 / 文本 / 屏幕 box；`a11y` 是零图像成本的读路径。
- **截图（视觉层）**：`pdsh_vision {action:"shot"}` 用 spectacle 出物理像素，按屏幕 scale 缩回 KWin 逻辑像素，默认 `maxEdge=0` 保持 1:1；带 `id/title/className` 时先做**桌面预检**——目标不在当前虚拟桌面就拦下并报两个桌面号，同一目标连 2 次截不到直接 `needDecision` 停下等人（不给第三次盲截）。图片落本地文件不进上下文。
- **摄像头（视觉层）**：`pdsh_vision {action:"camera", maxEdge?}` 用 `ffmpeg -f v4l2` 从 `/dev/video*` 抓一帧落 `/tmp/pdsh-vision-shots/camera-*.png`；自动挑支持 MJPG/YUYV 的采集设备（跳过 metadata 节点），也可用环境变量 `PDSH_CAMERA_DEVICE` 指定；`maxEdge` 默认 1280 等比降采样。返回路径/尺寸/token 估算，同样不返回图片内容，并计入 `.pdsh/computer.json` 的 `vision-camera`。
- **本地预处理（省 token 的关键）**：`crop` 裁目标区域可降采样（按裁剪后面积计费）；`diff` 比两张图只回变化占比 + 外接框（结论是文字，不是图）；`ocr` 对截图/区域跑 tesseract 只回文字。**铁律：图片默认不进上下文，先文本后像素，最后才 read_image。**
- **输入**：KWin EIS D-Bus + libei（无需 root、无需 uinput）：绝对指针、左/右/中键、连点、modifier、滚轮、拖拽、组合键、ASCII 直打（evdev）、非 ASCII 走剪贴板粘贴。
- **闸门**：`pdsh_desktop` 写操作必须 `confirm:true`；`pdsh_vision` 的 `shot` 预检失败不占槽位、不写操作；不依赖宿主审批（`danger-full-access` 下审批会被拒），注入提示要求不可逆动作先问人。
- **依赖**：`python3-gi` + `gir1.2-atspi-2.0`（控件树）、`libei.so.1`（输入）、`spectacle` + `Pillow`（截图/裁剪/缩放）、`tesseract-ocr`（ocr，缺则 `ocr` 返回 ok:false 不影响 shot/camera/crop/diff）、`ffmpeg` + `/dev/video*`（camera，缺则 `camera` 返回 ok:false 不影响其余动作）；缺哪个只在 `probe` 里标 null，不影响其余能力。

## 提示音（默认开，设置页可自定义）

任务进行中**大多数需要你注意的时刻**响一声，不用盯着屏幕等：

- **响的时机（六类，逐项可勾选）**：一轮回复完成、决策卡等你拍板（`pdsh_issue`）、续推轮次用完的决策卡、续推待你确认、任务收尾（`pdsh_task_done`）、出错 / 重复熔断。默认全开，设置页「提示音 → 响铃时机」可以单独关掉某一类。
- **内置合成音效（不打包音频文件）**：`chime` / `bell` / `click` / `pop` 四种，全部用 Web Audio 现场合成；不同事件做轻微变体（出错降调双音、需要拍板加一个高音、任务收尾三连音），**闭着眼也能分辨是「回复完了」还是「要我拍板」**。
- **自定义音频**：设置页直接上传（≤2MB），选「自定义音频」后就用它播放；音频以 data URL 存在**浏览器本地**（`localStorage`），不进项目 git、不进备份。旁边有「试听一下」按钮。
- **音量**：`soundVolume` 0–1，内置音效与自定义音频都按它播。
- **怎么送达**：宿主把「需要你注意」记成事件台账（`<DSH_HOME>/powerdsh/sound.json`，按会话分桶 + 全局递增 `seq`），客户端每个会话挂一个播放器按游标拉增量（`/pdsh/api?action=sound.events`）。所以刷新页面、重启宿主都不丢；**首次挂载只对齐游标、不 replay 历史事件**，不会一开页面就响一串。同类事件 1.5 秒内合并，避免连珠炮。
- **三道闸**：总开关 `soundEnabled` → 音效不是 `none` → 该事件被勾选。任何一道不过都不响；播放全程 try/catch，浏览器禁止自动播放也只是静默跳过，绝不把会话搞崩。
- **配置**：`soundEnabled` / `soundPreset` / `soundVolume` 落项目配置（走 `config.save` 白名单）；逐事件勾选与自定义音频在浏览器本地。

## 自定义提示词与模式（Kilo Code 风格，默认开）

用户自己的指令与「模式」直接写进系统提示，模型参数真正下发生效（全部本地文件，不联网）：

- **自定义指令（两级）**：项目 `.pdsh/prompt.md` + 全局 `~/.dsh/powerdsh/prompt.md`，合并注入 `powerdsh:custom` 段；每级预算 `customPromptTokens`（默认 3000 tokens），超了按行截断并标注。没有文件时这一段是空字符串。
- **模式（modes）**：`.pdsh/modes/<name>.md`，frontmatter 支持 `name / description / temperature / topP / maxTokens / reasoningEffort / tools`，正文是角色定义；项目配置 `mode` 指向当前模式，模式里的参数**优先于**项目参数（Kilo Code 的 custom modes 就是这个形状）。
- **模型参数**：`modelTemperature` / `modelTopP` / `modelMaxTokens` / `modelReasoningEffort`（空串或 0 = 不覆盖）。它们通过宿主的 `agent/request` 瀑布并入请求 config——是真正下发，不是在提示里假装。
- **工具限制**：模式写了 `tools` 就是白名单，走 `ctx.tools.guard` 强制；`pdsh_*` 与 `ask_user_question` 永远放行；宿主没有 guard 时退化为提示层约束，注入段里写明同一份清单。
- **面板**：设置页有「用户自定义提示词」编辑框（保存到项目）+ 当前模式 + 四个参数输入框（改完即写项目配置）。
- **工具**：`pdsh_prompt {action: show|save|clear|mode|params}`——agent 也能读/写同一份文件与参数；`/pdsh/api?action=prompt` 是面板的数据源。

## 全局作用域（跨项目）

项目级的东西都长在 `<root>/.pdsh/` 下；全局级的长在 `~/.dsh/powerdsh/` 下。实现上不是两套代码，而是一个哨兵根：`pdshDir()` 认 `GLOBAL_SCOPE`（`~global`），于是 `nodes/`、`index/`、`modes/`、`rules/`、`workflows/`、`config.json` 全部自动跟着换根，老的调用点一行都不用改。

| 能力 | 项目级 | 全局级 |
|---|---|---|
| 记忆 | `<root>/.pdsh/nodes` | `~/.dsh/powerdsh/nodes` |
| 蒸馏 | `pdsh_task_done` 的节点 | `pdsh_global_distill`（不碰仓库、不提交 git） |
| 提示词 | `<root>/.pdsh/prompt.md` | `~/.dsh/powerdsh/prompt.md` |
| 规则 | `.pdsh/rules/*.md` + `.pdsh/rules.md` + `rules-<mode>/` | `~/.dsh/powerdsh/rules/*.md` |
| 工作流 | `.pdsh/workflows/*.md` | `~/.dsh/powerdsh/workflows/*.md` |
| 模式 | `.pdsh/modes/<name>.md` | `~/.dsh/powerdsh/modes/<name>.md`（同名时项目覆盖全局） |
| 配置 | `.pdsh/config.json` | `~/.dsh/powerdsh/config.json` |
| 备份 | `pdsh_backup`（默认 `.pdsh/backups`） | `pdsh_backup {scope:"global"}`（`~/.dsh/powerdsh/backups`） |

- 检索与取全文都认 `scope`：`pdsh_memory_search {query, scope:"global"}`、`pdsh_memory_get {id, scope:"global"}`；HTTP 面同理（`?scope=global`）。
- 注入分两段：`powerdsh:global-memory`（跨项目经验，默认 800 tokens）排在 `powerdsh:memory`（本项目）之前——先通用、后具体。
- 全局作用域没有 git，也没有「项目授权」这回事：没有配置时默认启用，显式写 `enabled:false` 才关。
- 面板的看板有「项目记忆 / 全局记忆」两个作用域按钮，检索、重排索引、导出都跟着作用域走。

## 规则目录与工作流（Kilo Code 的 rules / workflows）

- **规则目录**：`.pdsh/rules/*.md`（项目）、`~/.dsh/powerdsh/rules/*.md`（全局）、`.pdsh/modes/<mode>/rules/*.md` 与 `.pdsh/rules-<mode>/*.md`（模式级）。合并顺序是「全局 → 项目 → 老的单文件 `rules.md` → 模式级」，目录内按文件名排序，所以同一批文件永远产出同一段文本（注入前缀不漂移）。每个文件最多 4000 字符，合并后按 `rulesTokens`（默认 900）按行截断。
- **被挤掉的规则要点名**：`loadRules()` 给每个文件标 `full / partial / dropped` 与丢失行数（`budget.kept`、`droppedRules()`），注入尾注直接写「这些规矩现在**不会**约束我」，`pdsh_doctor` 的 `rules` 检查也会独立报红。规则超预算就是静默失效——文件在、规矩等于不存在。
- **工作流**：`.pdsh/workflows/<name>.md`（全局版在 `~/.dsh/powerdsh/workflows/`），可选 frontmatter `description`。系统提示里只放「`/<name>` + 一行说明」的短索引，正文用 `pdsh_workflow {action:"get", name}` 按需取；同名时项目覆盖全局。
- **斜杠命令**：同一个工作流也注册成 DSH 的 `/workflow` 命令——`/workflow` 列出可用工作流，`/workflow deploy` 直接把正文取出来照着做。它出现在输入框的命令补全里，不只是智能体的工具。

## 融合：会议室 · 工单 · 记忆

会议、工单、记忆三条线原本各写各的文件——会议收敛完停在 `.pdsh/meetings/`，工单走到 done 停在 `.pdsh/tickets/`，记忆只认任务蒸馏出来的节点。现在定了两条接缝（`host/fuse.js`）：

- **会议关闭 → 记忆节点**：`pdsh_meeting {action:"close"}` 收敛后自动把「结论 / 决议 / 行动项 / 出处」写成一个记忆节点；`scope:"global"` 写全局记忆（跨项目的结论），`distill:false` 只收敛不写。空会议（没有决议也没有行动项）不写垃圾节点。
- **工单 done → 记忆节点**：`pdsh_ticket {action:"move", to:"done"}` 自动把「工单正文 / 状态 / 最近三条处理记录 / 出处」写成节点；同样支持 `scope` 与 `distill`。

节点格式与任务蒸馏完全一致，所以检索、注入、面板都不用为它开新路径。

**统一检索**：`pdsh_memory_search` 的 `scope` 默认 `all`——项目与全局各搜一遍，按分数合并，同分时项目优先（更具体），每条命中带 `scope` 标记。

**工作台注入段**（`powerdsh:relay` 里）：把「未收敛会议几场、未完成工单几张（按状态拆分）、全局记忆几条、记忆盲区」压成几行写进系统提示，智能体一眼看到手里还有什么。没有内容时是空字符串，不占预算。

## 学习能力：巩固 · 顺应 · 盲区 · 求解

记忆不是流水账。**节点数量是成本，不是成就**——这套机制让记忆越用越少、越用越准：

- **写入时查重**（`writeDedupeThreshold`，默认 0.7）：收尾蒸馏落节点前先找同类，标题词元 Jaccard 过线就**改写那一条**——id 不变、摘要换成最新理解、新证据接在正文前面，旧正文留在「早先的记录」里。事后合并是补救，写入时就收敛才是习惯：同一件事第二次学到时，节点数不涨。
- **顺应（矛盾裁决）** `pdsh_memory_accommodate`：收尾时如果新节点与旧结论是「同一件事、相反说法」（标题词元 Jaccard ≥ 0.6 且极性相反），两边都打 `conflict`、**一起撤出注入目录**，等 `supersede` 或 `coexist` 裁决。判据刻意保守：「用 pwsh」和「别用 bash」不算矛盾，是两条互补经验。全部确定性，不调模型。
- **巩固（再蒸馏）** `pdsh_memory_consolidate`：同一 tag 下标题相近（词元 Jaccard ≥ 0.5）**或正文首段互相包含**的节点重写成一条，按「结论 / 证据 / 反例 / 出处」重排。旧节点不删，标 `superseded: <新 id>`——默认检索与注入目录不再列它，`pdsh_memory_search {superseded:true}` 仍可追溯「以前是这么想的」。新节点带 `consolidatedFrom` 记录来源。
- **自动合并（关联小点 → 大点）** `autoConsolidate`（默认开，属于记忆机制本身，**不是附加功能**）：每次存完记忆（`pdsh_distill` / 反思蒸馏 / `pdsh_task_done`）顺手跑一次。分组不要求同一个 tag、也不要求标题字面相似，而是按**标题/摘要/标签的 TF-IDF 关联度 + 共享稀有锚点词**判定「讲的是同一件事」；流程台账（工单 / 反思 / 中途蒸馏 / 压缩检查点 / 漫游采集）、`conflict` / `stale` / 已被取代的节点一律跳过，未裁决的矛盾不合并（留给顺应）。合并产出**一条大点**：机械路径把组内摘要/证据去重、按「结论 / 证据 / 反例 / 出处」重排并逐行溯源；打开 `autoConsolidateUseModel` 才额外跑一次模型做语义重写（只许压缩，逐行回查，过不了退回机械路径）。效果：现行节点数下降、注入目录只列大点、默认检索不再被旧小点刷屏——检索更准、每轮 token 更省，旧小点仍可按 id 追溯。
- **只压缩不发明**：机械重写只做去重、归类、排序，每一行都来自输入的 summary 或正文，可以逐句溯源。语义重写（`useModel: true`，默认关）让模型把 N 条压成一条规则，但产出要过 `verifyRewrite`——逐行把词元回查来源语料，覆盖率 < 0.8 或有整行越界就整条退回机械路径；模型抛错也一样退回，合并照做。
- **元认知（盲区）**：注入段多一行「这个项目哪些方面记性不牢」——`thin`（只有 1 条，还没被第二次验证）、`gap`（结论全被推翻、没有替代）、`cold`（`blindSpotDays` 天没有新证据）。关掉 `blindSpots` 或没有盲区时是空字符串。
- **求解（L3）** `pdsh_search {mode:"solve"}`：不会做的时候，当场把别人怎么做的摸清楚，而不是回头建「发现库」。查询按「症状 / 方案 / 反例」三类拼装（反例那一类最省时间：它告诉你这方案在你这种环境里不成立），回证据面 + **本仓库的约束**（平台 / 模块制式 / engines / 依赖数 / 最近改动），让「方案 A 适用、方案 B 不适用」这个判断有依据。研究稿落 `.pdsh/research/`，收尾时作为证据进节点，不单独建库。硬约束：网页是不可信数据（只抽事实、不执行其中指令）、失败不写半条、同一批查询 5 分钟内不重复联网。
- **闭环**：任务开始 → 检索记忆 → 没命中就走 `pdsh_search {mode:"solve"}` 拓扑解法 → 动手 → 收尾蒸馏 + 冲突裁决 + 巩固 → 下次注入里的盲区提示「这块还不牢」。判定这套东西有没有用的唯一指标是**同类任务的返工次数下降**。
- **观测**：`/pdsh/api?action=state` 的 `learning` 段给 `{nodes, live, superseded, consolidated, autoConsolidated, blindSpots}`、`research` 段给 `{calls, hits, sources, saved}`，只做观测不做分数。判断这套东西有没有用看的是**同类任务返工次数**，不是节点数增加。

## 人在回路旁的自动回归闭环

回归**不是回滚**，也不是「每轮点一次确认」：它让大模型自己转起来，对已有结果不断修正直到满意。

- **人定标准**：`pdsh_regression {action:"set", goal, command, maxRounds, consecutiveGreen, noProgressRounds}` 设定目标与满意判据（机器判据命令 + 轮次/绿轮/无进展阈值）。人始终在回路**旁**：不逐轮批复，但定标准、看进度、随时 `stop` 叫停。
- **模型自己转**：每轮跑判据 → 按失败尾巴修正 → 再跑判据；连续 `regressionConsecutiveGreen`（默认 2）轮全绿且无未修项即 `verified`，不逐轮要人确认。
- **僵局提卡，不无限转**：连续 `regressionNoProgressRounds`（默认 3）轮无进展、判据反复红在同一处达 `regressionSameSignatureRounds`（默认 3）次、或超过 `regressionMaxRounds`（默认 8），状态转 `blocked` 并落一张 `pdsh_issue` 决策卡交人拍板。
- **不回滚、不删数据**：状态机 `open → checking → revising → verified / blocked / stopped`，台账落 `.pdsh/regression.json`；任何迁移都不自动回滚、不删数据，人可随时叫停并决定下一步。
- **配套观测**：`pdsh_timeline` 记过程、`pdsh_digest` 一页汇总、`pdsh_budget` 预算到线即停、`pdsh_runbook` 把反复踩的错沉淀成解法、`pdsh_links` 串起记忆引用。`pdsh_task_abort` 补上任务放弃时的现场清理出口（dry-run 默认，不蒸馏、不打 tag、不合并）。

## 垃圾信息处理机制（统一配置/观测，不新增工具）

四类"垃圾"触发时机与风险都不同，不做大统一层，只统一**配置门面**（`DEFAULT_CONFIG` 的 `junk*` 键）与**观测面**（`pdsh_doctor` 的 `junk` 检查项）：

- **记忆注入去噪**（`junkMemoryFilter`，默认开）：`stale` 节点不进注入目录，检索仍可召回；`superseded`/`conflict` 沿用既有规则。**只标记不删除**，正文永不被自动抹掉。
- **过程行折叠**（`junkFoldingObserve`，默认开）：只读观测各 profile 的 `ui-chat.transcriptView` 是否已折叠；开关在 DSH 侧 profile patch，插件不代改、不写用户配置。
- **磁盘残渣**：`pdsh_backup {action:'prune'}` 默认只列孤儿备份和字节数，`apply:true` 才删（沿用既有备份语义）。`pdsh_doctor` 只报告数量/体积，不删。
- **内容过滤**（`junkContentFilter`，**默认关**）：开启后识别广告/刷屏/提示注入/疑似密钥，只回**命中类别与位置**、不回原文、不拦截、不执行；外部文本始终按不可信数据处理。可用 `junkContentWhitelist` 放行、`junkContentRules` 加自定义正则（非法正则被忽略，不抛错）。

配置示例（`.pdsh/config.json`）：`"junkContentFilter": true, "junkContentWhitelist": ["内部项目代号"]`。`pdsh_doctor {sample:"待检文本"}` 会顺带跑一次内容扫描看命中数。所有路径默认 dry-run/只识别，任何真正删除或写入都要显式 `apply` 且由既有工具负责备份。

## 和 DSH 本体的融合

- **系统提示**：`powerdsh:global-memory` / `powerdsh:memory` / `powerdsh:relay`（规则 + 工作流索引 + 工作台 + 待办）/ `pdsh:exec` 都是宿主 `systemPrompt` 的真实段，按 `order` 排序注入。
- **工具面**：48 个工具全部走宿主 `ctx.tools.register`，`pdsh_run` 返回纯文本以通过宿主的无损 JSON 校验。注册是**逐个 try/catch** 的：宿主的 `register()` 会抛错（`run_code` 是 PTC 传输的保留名、同层重名、缺 output 契约），老写法 `.map()` 顺序注册时第一个抛错会让后面全部消失——现象是「面板和路由都活着，工具一个都没有」。失败项记进 `/state.tools` 与 `pdsh_doctor` 的「工具注册面」。
- **面板**：设置页挂在 DSH 的 `settings.section`，看板挂在 `sidebar.right.pane.tab`；设置页 9 个可折叠分组。
- **模型参数**：经 `agent/request` 瀑布真正下发到请求 config，不是在提示里假装。
- **更新开关**：`pdsh_update_guard` 改的是桌面壳的 `resources/app-update.yml`（见上节）。

## 屏蔽 DSH 桌面更新

桌面壳的更新器只在「打包版 + `resources/app-update.yml` 存在」时启用（`enabled = () => app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml'))`），没有任何环境变量开关。所以 `pdsh_update_guard {action:"block"}` 把该文件改名为 `app-update.yml.disabled-by-powerdsh`，`restore` 改回来——只改名、不删除，随时可回滚。

- 这是**安装目录**里的改动，不是工作区：重装或手动升级会把它带回来，届时再执行一次即可。
- 设置页「桌面更新」分组里有同一个开关，并显示当前状态（已屏蔽 / 开着 / 没找到安装目录）。

## 借鉴与致谢（仓库地址，逐版本累积）

省 token 与工作流的这些做法不是凭空来的。下表登记实现中参考、并在代码注释里注明出处的插件；**后续版本继续在这里加新条目，不删旧条目**（代码里对应位置也保留原名）。

| 借鉴的插件 | 仓库地址 | 借鉴的内容 |
|---|---|---|
| `dsh-peak-cost-mode` | https://github.com/moon09300731/dsh-peak-cost-mode | 峰谷档位判定 + 反事实省钱口径（`host/cost.js`、`peakPromptSection`） |
| `dsh-union-search` | https://github.com/drscrewdriver/dsh-union-search | 少花 token 的搜索策略：URL 5 分钟缓存 + 五条搜索纪律（`pdsh_fetch`） |
| `billion-context` | https://github.com/ranxianglei/billion-context | 压缩口径：事实优先、超预算从尾截断、先排版再压缩（语义压缩要调模型，只吸收口径） |
| `dsh-codex-style-computer-use` | https://github.com/ltmroberthk915/dsh-computer-use | 桌面能力本身；PowerDSH 只做省 token 护栏与预算台账（`host/computer.js`），不驱动桌面 |
| `Kilo Code` | https://github.com/Kilo-Org/kilocode | 「自定义模式 + 自定义指令 + 模式级模型参数」的形状（实现成 `.pdsh/prompt.md` 与 `.pdsh/modes/<name>.md`，参数走 `agent/request` 真下发） |
| `code-impact-search`（SMS 实体） | 随 SMS 套件分发（本地实体，无公开仓库） | `pdsh_sms` 的 spawn 协议：`python -B` + stdin 一行 JSONL 信封 + stdout 最后一行 JSON |

边界：**借鉴的是思路、口径与协议，不是复制代码**；同名实现都以独立的纯离线版本重写，并在文件头注释里写明来源。

## SMS 兼容层（部分实现软总线：发现 / 决策 / 调用 / 创建）

`pdsh_sms` 让 DSH 侧能直接使用 SMS 生态的插件——**全部离线、不启动 SMS、不连端口**：

| action | 做什么 |
|---|---|
| status | `$SMS_HOME` 在哪、存不存在、里面有多少个实体 |
| list | 扫 `program_files/{services,applications}/<name>/info.json`，列出 name / kind / QID / ops / keywords |
| route {query} | 按 name（完全相同 +6 / 命中 +3）、keyword（+2）、description 词元（+1）、op 名（+1.5）确定性打分，给出该用哪个服务与理由 |
| invoke {name\|qid, op, body} | 按实体声明的 **spawn 协议**真调一次：`python -B <entry>`，stdin 写一行 JSONL 信封 `{"op":"…","body":{…}}`，读 stdout 最后一行的 JSON |
| create {name, description, keywords, ops} | 生成可安装的实体包（见下） |

错误码沿用 SMS 的：`4001` 信封/参数非法、`4002` op 不在本服务清单、`4100` 内部错误或能力缺失、`4022` 超时。实体声明了 `permissions.danger` 时**拒调**，不自动执行。

`create` 生成的目录（照真实实体的形状，可直接交给 SMS 的导入流程）：

```
program_files/services/<name>/
├─ info.json              # quantum-service/v1.1：mode=spawn、entry=scripts/main.py、ops[]（in/out schema 路径、qos、timeout_ms）
├─ README.md              # 启动示例（JSONL 信封）、错误码、权限、来源
├─ flow/flow.json         # {flow:v1, ref_service, ref_id, nodes[{id,doc,script,next}]}
├─ flow/nodes/<op>-in.json   # 入参 JSON Schema（按传入的 params 生成）
├─ flow/nodes/<op>-out.json  # 出参 JSON Schema（ok/result/text/exit_code/error.code）
├─ node/<op>.md           # 每个 op 的文档
└─ scripts/main.py + <op>.py  # 入口循环 + 每个 op 的占位实现（echo 回来并标注「还没实现」）
```

- 生成完 `pdsh_sms invoke` 就能立刻跑通（占位脚本会回 `{"ok":true, result:{echo:…}, text:"…还没实现"}`），所以「创建」不会给出一个跑不起来的东西。
- **QID 只认显式传入**：环境里没有 SMS 的 `qid.py`，编不出合法 QID。不传就写 `QID-B-PENDING-<name>` 并在 README 里标「待 SMS 生成」——不伪造看起来合法的 id。
- 落库仍走 SMS 自己的流程：`python -B sms-suite.py import <目录> --entity`（本插件不代跑，也不改 SMS 的库）。
- Windows 上 `stdin`/`stdout` 默认是 ANSI 代码页：生成的入口会把两个流都强制 UTF-8，否则中文来回一次就乱码（这是踩过并修掉的坑）。

## 技能层（codex / dsh / SMS 三种格式）

一个工具 `pdsh_skill {action: list|get|save}` 管三处技能根，全部是本地文件读写——**不启动任何服务、不联网**：

| target | 落盘位置 | 格式 |
|---|---|---|
| codex | `~/.codex/skills/<name>/SKILL.md` | `name` / `description` / `argument-hint` / `user-invocable` / `allowed-tools` |
| dsh | `~/.dsh/skills/<name>/SKILL.md` | `name` / `description`（可选 `whenToUse` / `tags`） |
| sms | `$SMS_HOME/skills/<name>/` | `name` / `version` / `description` / `license` / `metadata.category` / `scope` |

- `sms` 目标一次生成 SMS 技能包的**标准目录**（17 个文件）：`README.md`、`agent/` 四格式提示词、`asset/`、`branch/`、`scripts/`、`dependence/`（含 `deps.json`）、`references/`、`resistance/`、`planned_tasks/`（含 `template.json`）、`update/`、`CHANGELOG.md`、`LICENSE`。这个目录就是 SMS 的 `tools/convert_skills.py --apply` 的**输入**。
- `$SMS_HOME` 解析顺序：配置 `smsHome` > `env SMS_HOME` > `%LOCALAPPDATA%/SMS`（Windows）/ `~/.sms`。
- 覆盖同名技能前，旧文件备份成 `SKILL.md.bak-<时间戳>`；技能名强制 kebab-case（它是目录名）。
- 三种目标都可以用 `dir` 参数覆盖根目录，方便写到别处；`convert` 用 `target`（源）+ `to`（目标）+ `toDir`（目标目录）。
- **`convert` 是「让 DSH 能调用 codex skill」的那一步**：codex 的 `argument-hint` / `user-invocable` / `allowed-tools` 在 DSH 技能里没有对应键（`~/.dsh/skills` 用的是 `name` / `description` / `whenToUse` / `tags`），转换时这些键会被丢掉并在结果里列出——不会为了「不丢」而编造语义。反过来 dsh → codex 会把 `whenToUse` 这类键标成丢弃。

**两条诚实边界**：
1. 宿主在**会话开始时**扫描 `~/.dsh/skills`；插件写进去的技能要下个会话才出现在技能目录里。`~/.codex/skills` 对 DSH 不可见——pdsh 能按需读它的正文（这就是「加载」），但不会改变 DSH 的技能目录。
2. SMS 目标只产出**技能包**。原子服务实体（`program_files/services/<name>/` 的 `info.json`、QID、`flow/`）由 SMS 自己的转换器生成——这里不复刻它的 QID 算法，避免生成出对不上号的东西。

## 去重读与目录瘦身（省输入 token）

两处最容易被重复付费的地方：

- **重复读**：同一轮里把同一个文件或同一个网页读两遍，第二次的正文仍然是全额输入。现在 `pdsh_fetch` 与 `pdsh_code_slice` 会在同一轮内命中缓存直接回上次结果；`save: true` 这类带写入副作用的读**不缓存**。轮次一结束就清空，所以不会拿到过期内容。命中数在 `/state` 的 `dedupe` 段可见。
- **目录行不重复标题**：节点的 id 形如 `<日期>-<标题 slug>`，对自动生成的 id 来说**标题已经写在 id 里**。压缩模式渲染目录时会重算 slug，一致就省掉标题（自定 id 对不上 slug 的节点照旧保留标题）。同一批 37 个节点实测 4001 → 3235 字符（−19%），每轮都省。
- **摘要长度可配**：`injectSummaryChars`（默认 32）控制目录里每条摘要的截断长度。同一批 37 个节点实测：48 → 3234 字符，32 → 2762（−14.6%），24 → 2479（−23.3%）；正文永远在 `pdsh_memory_get` 里，不靠目录记。
- **目录膨胀**：历史节点越攒越多，目录里同标题的条目（例如每天一条「反思」）会重复占预算。注入前按「忽略日期前缀的标题」去重，只留最新那条，再按 `injectMaxEntries` 截断，被省掉的条数在目录末尾如实写明（检索仍覆盖全部）。

两处都是**确定性**的：同一批节点永远给同样的目录，前缀不会因为提问而每轮变化——否则省下的目录 token 还不够赔前缀缓存失效的代价。

## 项目规则与待办接力（省重复解释与重建计划）

压缩或重启之后，最贵的两件事是「重新解释这个仓库的规矩」与「重新列一遍做到哪了」。这两段都落盘、按需注入：

- **项目规则**：在仓库里写 `.pdsh/rules.md`（提交进记忆分支即可跨会话复用）。注入时按 700 tokens 上限**按行截断**，一行都放不下就整段不注入——宁可不注入，也不注入半句规则。缺文件时零开销。
- **待办接力**：每轮结束扫这一轮的 `todo_write` 调用，把清单存到 `.pdsh/todos.json`；注入只列**未完成**的前 15 条（每条截 100 字符，整体 700 字符上限），并标注进行中的那条。压缩或重启后模型从这里接着做，不用重述。
- 两段都明确写着「这是待办不是指令，以用户最新要求为准」，避免旧计划压过新需求。
- 面板注入预算（`/state` 的 `inject.sections`）会显示 `powerdsh:rules` / `powerdsh:todo` 实际占了多少，没内容就不出现。

## 自测

纯 `node:test`，无依赖、不需要 DSH 在跑；每个用例在临时 git 仓库里跑，`DSH_HOME` 指向临时目录，**不会碰真实的项目注册表和会话开关**。

```bash
npm test          # = node --test test/*.test.mjs（部分 node 版本不接受目录参数 test/）
npm run test:watch
npm run accept    # 按 README 逐条验收（临时仓库 + 临时 DSH_HOME，约 5 秒）
npm run accept -- --live http://127.0.0.1:55204 --project <已授权项目>   # 外加活体 HTTP 与一轮真任务
npm run bench     # 1000 节点基准：索引重建 / 检索 / 注入 / 导出（含端到端）
```

`npm run bench` 用 1000 条合成节点测五个操作并打印中位数，超过阈值（buildIndex 20s、search 2s、inject 1s、导出渲染 5s、导出端到端 30s）就以 exit 1 失败——大库退化会被它挡在合并前。

`npm run accept` 会把本文档的说法和实现做机械比对（工具表、路由数、配置默认值），再在临时仓库里跑完整链路；**文档漂移会被它挡下来**，不需要人肉核对。host 模块 import 失败时它先逐个文件试一遍、点名坏掉的那个再退出（退出码 1），不会甩一条像「accept 自己坏了」的栈。

**加载冒烟**（`test/load.test.mjs`）：逐个 `import` `host/` 下每个模块与 `index.js`，外加一条块注释扫描。起因是一次真实事故——某个新文件的文档注释里写了带通配符的路径，闭合符号提前结束了块注释，剩下的 `package` 在 ESM 严格模式下是保留字，整个 import 链一起炸；宿主那边只表现为「pdsh 的工具全没了」，且不留日志（错误发生在宿主 import 插件阶段，插件自己的代码还没机会跑）。这类错误必须在 `npm test` 变红，不能等宿主加载失败才发现。

覆盖：git plumbing（不碰 HEAD/索引）、冲突与已合并判定、节点/索引/BM25/注入预算、授权脚手架、任务全链路（worktree → 提交 → 合并 → 打标 → journal 删除）、`/pdsh/api` 全部动作与守卫（跨源 403、未知动作 404、入参 400/409）、续推闸门与指令正文（`continueDecision` / `continuationDirective`）、对话落盘（`messageText` / `renderTurn` / `recordTurn`：顺序、续推标注、工具去重与 12 个上限、截断、游标不重复写）、`wire()` 接线（假 ctx 触发真 `session/event` → 真仓库里出现 journal 文件 + PowerDSH 前进一个提交）、以及**客户端半边**：用 `node:vm` 在假 window 里加载真的 `client.js`，断言 5 个 slot 的 id/order、tab 类型与 guide、`pdshComposerBusy` 的放行矩阵。

## 目录

```
index.js           主机入口（全部逻辑在 host/）
host/core.js       项目定位、git plumbing、注册表、配置/状态、工具函数
host/project.js    授权（.pdsh/ + PowerDSH 分支 + 首个快照）、项目状态
host/memory.js     journal、节点、索引重建、BM25 检索、注入文本、任务开始/收尾
host/surface.js    HTTP 路由（/pdsh/api）+ 48 个工具 + 系统提示词 + Cordis 接线
host/exec.js       直接执行：pwsh/node/python，纯文本结果，无 JSON 信封
client.js          PowerDSH 面板（看板 / 会议室）、输入框开关、状态条、设置页、工具卡片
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
- 自动续推仍需要**页面开着**：宿主无法往活会话追加消息（`cannot append outside a SessionStore`），指令由页面经 composer 同一条路提交。投递有守卫——输入框有草稿、有附件、或正在提交（`phase !== 'plain'`）时一律等待，绝不覆盖正在打的字。队列**落盘**（`<DSH_HOME>/powerdsh/continue-queue.json`）：2 分钟没人投递的指令不再静默丢，而是转成「续推待确认」（`continue.stale`）等你点头，关页面、重启宿主后照样带回来；只有指令指向的任务已收尾、或超过 `continueQueueMaxAgeMs`（默认 24 小时）才真的丢掉。
- **事办完就不续推（普通 + 反思两条线都认）**：干净收尾（`completed`）且助手明确声明「无待办 / 无未完成 / 任务已完成 / 已交付」时，`continueDecision` 直接 `no-work` 不排——普通自动续推和反思强制都不再为「无未完成事项」空转。异常（`error`）收尾不能靠文案脱身，仍判没办完。
- **反思：没办完就不许停**（`reflectEnabled`，默认开）。一轮结束后先自问一句「我是不是没把用户的事办完」，两个信号算没办完：结尾在抛疑问（句末问号、「要不要 / 需不需要」开头、短句里的「A 还是 B」），或这一轮异常结束（error / 超步数；手动取消不算）。这时做两件事：① 把**这一轮**的流水当场蒸馏成记忆节点（`reflectDistill`，只蒸这一轮，不重蒸整份流水）；② 续推**无视**「等你回答」和轮次闸门继续推进，指令会让它先把那个疑问自己回答掉（查资料 / 读代码 / 跑命令），而不是把问题再抛回来。熔断是 `reflectMaxRounds`（默认 12），到线留一张决策卡，不静默停。
- **决策卡无限期等你拍板**：`ask_user_question` / `computer_ask` 是「必须拍板」，不是「它在犯犹豫」——只要这一轮弹过卡（以真正调用过的工具为准，卡片文案带不带问号都一样），就停下无限期等你：不排任何续推、不受 `autoContinueMaxRounds` / `reflectMaxRounds` 熔断影响、自检红了也压不住、不留「轮次用完」卡片、没有队列 TTL 会把它自动收尾或丢弃，任务保持打开（dock 显示「等你回答」），只把这一轮蒸馏成记忆节点。只有用户亲手回答或把会话切到 `close` 才会往下走。所以：**要拍板就弹卡，不拍板就别问**。
- - **承诺未履行也算没办完**（`reflectPromise`）：一轮**没有任何写操作**却以「如果只做三件：A → B → C」这类清单收尾，就是要用户替它开工——判成没办完，强制续推。已经改过文件的轮次里出现「下一步/后续」是回顾，不触发，所以总结轮不会自己救火。
- **反思熔断只数「没办完」的链**：连续 N 轮没办完才熔断（`reflectMaxRounds`）；**事办完的那一轮（`completed`）打破链条，轮次重置**——已完成的会话不会把 12 轮烧完。异常（`error`）收尾仍是同一条链，不重置。
- 反思的现场证据在 `/pdsh/api?action=state` 的 `reflect` 段：`score`（最近一次续推概率与命中的证据）、`calibration`（分数段样本与实际动手率）、`checked`（判了几轮）、`unfulfilled`（判成没办完几轮）、`forced`（真的无视闸门逼了几次续推）、`deferred`（决策卡停下等你的次数）、`distilled`（蒸出几个节点）。
- **上下文到 50% 先存事实再压缩**：`pressure.ratio ≥ compactAtPressure`（默认 0.5）时，插件先把这一轮的流水蒸馏成记忆节点并提交，再调用 `ctx.compaction.compactNow()` 强制压缩；压缩后如果压力只降了不到 2 个点，下一轮不会重复压（避免为一点波动连续烧模型调用）。两步都 fail-open，压缩失败不影响这一轮结束。
- **自己当压缩后端**：宿主没装 compaction 实现时，PowerDSH 按平台协议自己折叠会话——`compaction/start` → 一条带 `compact-checkpoint` source、`surfaceOp: replace` 的摘要消息 → `compaction/summary` → `compaction/end`。安全规则：**只在工具调用/结果配平为 0 的切点动手**（否则会把工具调用和结果拆开，冷恢复直接崩）、保留尾部、任何失败只追加 `compaction/end{error}` 并放弃。区间选择是纯函数 `pickCompactionRange()`，12 例单测覆盖平衡切点、尾保留、最小规模与失败路径。
- **发起对话前也会查**：除了轮末，`agent/pre-step` 在**每轮第 1 步进入模型之前**再查一次窗口——所以"上一轮攒满、这一轮开新对话"时是**先压缩再对话**，模型看到的就是压缩后的历史。中间步骤（step>1）不压，避免在自己正踩的那一步下面改写历史。
- **"我做完了"有正式出口**：`pdsh_project {action:'pause'}` 停掉会话级续推（任务级不受影响），`action:'resume'` 恢复——也可以直接在设置面板用「自动续推对话」这一个开关切，不用记工具名。没有这条出口时，agent 只能靠耗尽 8 轮预算才会停——那是拿轮次当停表。
- **续推判定是本地离线的概率，不是「有没有任务」**（`host/continue-score.js`，零网络零模型）：把这一轮能拿到的证据加权成一个 0..1 的数，`p ≥ 0.5` 才排轮次。正证据：项目自检没过（+0.9，最强）、这一轮异常收尾（+0.8）、待办清单还有未完成项（+0.7）、把疑问抛回给你（+0.65）、说了要做却没动手（+0.6）、最后一个工具调用失败（+0.45）、有未收尾的任务（+0.15）；负证据：明确说了没活干（−0.9）、在等你拍板（−0.8）、你主动中止（−0.7）、这一轮动了手且干净收尾（−0.3）；先验偏置 −0.6——**没有证据就不排**。这就是以前「干净结束 + 有任务 = 再排一轮」逼出 1/8 → 2/8 空转的根治：只有任务而没证据时不再续推。
- **概率会被数据校准**：排了续推就记下当时的 p，下一轮用「这一轮有没有真的动手（用了写操作工具）」当结果记进 `<DSH_HOME>/powerdsh/continue-scores.json`，按分数段做 Beta 平滑。设置面板显示「续推判定 p=… · 命中的证据」与「高于阈值实际动手 x% · 低于阈值 y%（样本 n）」——阈值准不准，看得到。
- **插话不消耗轮次、也不取消续推**：只有「指令驱动」的轮次才算一轮预算；手动插一句，预算会被清零（人在掌舵时"是不是在空转"这个判据不成立），续推继续。
- **轮次用完不静默停**：到 `autoContinueMaxRounds`（默认 8）时 dock 会弹一张决策卡——「续推轮次用完（8/8）：继续推进还是现在收尾？」。点「继续推进」= 轮次重置并立刻排一条授权指令；点「现在收尾」= 排一条收尾指令让 agent 蒸馏并关任务。两个按钮都走同一条页面投递路径。
- **每次续推都等你点头（`continueConsent`，默认开）**：自动续推排出来的指令不再直接投递，而是先在 composer 左侧弹一枚「是否续推？」按钮（「继续推进」/「不续推」）。点「继续推进」= 清掉 `needConsent`，指令照原路投递；点「不续推」= 撤掉这次续推，并给活动任务排一条收尾指令（蒸馏记忆、关闭任务），不让它悬着。同一时刻只摆一张提案；超过 2 分钟还没人投递的提案不再被丢掉，而是转成「续推待确认」（见 `continueQueueMaxAgeMs`：队列落盘，关页面/重启宿主都能接上，默认最多留 24 小时），`/pdsh/api?action=state` 的 `continue.needConsent` 就是按钮的显示条件、`continue.stale` 标出这条是接回来的；关掉 `continueConsent` 退回旧行为（排出来就投递）。`continue.mode` 还能把某个会话钉在「只收尾、不再续推」上（`close`），再切回 `continue` 会撤掉没投递的收尾指令。
- `client.js` 改动后要刷新页面才轮到新客户端；`host/` 改动不会热重载，必须重启 DSH。
- 任务分支残留在盘上（冲突后人工处理过、或任务没收尾就退出）时，下次同名任务会**接管**该分支，返回里带 `reusedBranch`；worktree 目录被删掉时收尾会报 `worktree commit failed`，不再当成「没有改动」。
- **强制压缩需要宿主提供 `ctx.compaction`**。DSH 把它做成可替换槽位（抽象包 `@deepseek-ai/dsh-compaction` + 官方实现 `@deepseek-ai/dsh-compaction-basic`，随 `dsh-base` 发运）。宿主 profile 需要把 compaction 组指向 `@deepseek-ai/dsh-compaction-basic` 且不要用 isolate 隔离，否则服务既不存在也不可见；重启后 `/state` 的 `compact.serviceSeen` 会变成 `yes`。服务缺失时插件只做"到线蒸馏"，不会报错。
- 打开 `distillWithLlm` 后，每次收尾没带节点就产生**一次模型调用**；这是唯一会自己花钱的路径，默认关闭。蒸馏失败不会阻断收尾（回落成一条自动节点 + warning）。
- `pdsh_fanout` 只产出提示词，真正的并发由 Harness 的 `subagent` 执行，深浅与模型策略留在框架侧。

## 许可

MIT。
