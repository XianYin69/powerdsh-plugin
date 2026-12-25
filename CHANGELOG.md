# 更新日志

## 0.5.29 — 搜索主路换 Bing RSS，360 降为兜底

- **为什么**：用户反馈 360 搜索结果全是国内低质内容（漫游与 pdsh_search 共用这一引擎，垃圾来源直接灌进漫游闸门前的候选池）；必应出处干净。
- **主兜互换**：`searchNative` 主路改 Bing RSS（结构化、URL 无跳转墙），360 降为兜底补多词覆盖率；两路都空才报错，报错带上首路原因（failures 里仍能看清 NETWORK_DOWN 之类根因），`provider` 如实报实际走的路。已知代价：Bing 可能对多词查询降级，由 360 兜底承接。
- **测试**：research/wiring/git-tools 的主路断言按新主兜顺序校准；roam「开了就自己跑」改为 Bing 命中路径。全量 1195 pass / 0 fail；真机验证 `searchOnce` 主路 `bing-rss` 返回 8 条干净出处。

## 0.5.28 — 网络漫游蒸馏落点改全局记忆 + 垃圾内容闸门

- **为什么**：`roamRound` 用 `upsertNode(root, …)` 把漫游采集节点写进项目记忆，打开哪个工作区就污染哪个；机械抽取对每个命中都写节点、无质量闸门，CSDN 抓站文、电商类目页等垃圾内容成批入记忆。
- **落点全局化**：漫游蒸馏节点改写 `GLOBAL_SCOPE`（`~/.dsh/powerdsh/nodes`，与 `pdsh_global_distill` 同一落点），不进任何工作区；roam 台账（seen/搜索种子/当日预算计数/深挖队列）也搬到 `~/.dsh/powerdsh/roam.json`——漫游是用户级附加功能，与工作区无关，顺带修掉「每个项目一份预算、一份 seen 互不知道」。首次运行回落读旧项目台账一次，迁移当天不丢预算计数（防双花）。
- **垃圾闸门（宁缺勿滥）**：`scoreHit` 从排序变准入——种子词命中比例低于 `roamMinScore`（默认 0.5），或有效文本（正文摘录，缺正文用搜索摘要）短于 `roamMinBodyChars`（默认 300）的命中**只记 seen 不写节点**；新增 `debug.gated` 记账被拦数量。`mechanicalRoamNode` 的 summary 保留「外部网页漫游采集」标记（auto-consolidate 的 `LEDGER_SUMMARY_RE` 兜底依赖）。
- **全局注入去噪**：`injectText` 新增 `options.excludeRoamLedger`——summary 带漫游采集标记的节点不进注入目录（检索仍可召回），全局注入侧开启，不挤占真记忆的目录位；项目注入行为不变。
- **深挖指令改落点**：`DEEP_DIVE_NOTE` 显式指定「用 `pdsh_global_distill` 写全局记忆」，堵住深挖新会话用 `pdsh_distill` 写回项目记忆的污染路径。
- **种子派生**：项目索引 + 全局索引合并派生（项目优先，种子贴当前工作区话题、产出跨项目）；`roamStatus` 新增 `storePath` / `minScore` / `minBodyChars`；设置页「网络漫游」新增「垃圾闸门」行（分数≥/文本≥字），zh/en 内联字典与 `locale/*.json` 同步。
- **测试**：`test/roam.test.mjs` +`isolateHome`（台账全局化后测试必须隔离 DSH_HOME，防止把测试台账写进真实全局目录、测试间互相污染预算）；新增「落点与垃圾闸门」5 用例（闸门拦截/放行且写全局、台账迁移防双花、深挖指令落点、status 闸门线）；`test/memory.test.mjs` 新增 excludeRoamLedger 用例。全量 1195 pass / 0 fail，accept 156 PASS。

## 0.5.27 — 配置分层合并：DEFAULT ← 全局默认 ← 项目覆盖

- **为什么**：配置按项目分存（每项目一份 `.pdsh/config.json`），设置页只写当前会话的项目根；切到别的项目就像「配置丢失」。服务端早有 `scope=global` 通道（写 `~/.dsh/powerdsh/config.json`），但客户端从不使用，且全局配置不进会话注入链路。
- **分层合并**：`loadConfig` 改为 `DEFAULT_CONFIG ← 全局默认 ← 项目覆盖` 三层合并（`host/core.js`）。全局层只认 `DEFAULT_CONFIG` 已有的键、类型对得上的值；`enabled` / `autoAuthorize` / `backupDir` / `backupPluginNames` 是每个仓库自己的事实，不随全局下发；全局哨兵自身不套项目层。
- **覆盖层种子**：scaffold 新项目只写 `{configLayer:2, createdAt}`（只存显式覆盖）；存量全量默认快照按「与 DEFAULT 不同 = 覆盖」diff 读，不做写盘迁移。`config.save` 与全部 5 个配置写点（pause/resume、roam budget、prompt mode/params）统一走 `saveConfigPatch`：写基底 = 该层自己的覆盖集，绝不把合并结果写回（那是把全局值固化进项目的头号事故点）；`config.save` 的响应改回合并生效值。
- **设置页**：顶部新增「配置作用域」开关（仅本项目 / 全局默认，选择记在浏览器 localStorage）。全局模式下展示全局层、保存带 `scope=global`；项目模式展示合并生效值。文案 zh/en 内联字典与 `locale/*.json` 双份同步。
- **授权判定**：`validateProject` 的 `authorized` = 有配置文件且合并后 `enabled !== false`（覆盖层种子不含 `enabled`，只看原始文件会把种子项目判成未授权、把未接管仓库判成已授权）。
- **doctor**：`configLayer` 加入已知键，不再被当成旧版残留。
- **测试**：`test/surface.test.mjs` 新增「config layering」4 用例（全局到达项目且不固化进项目文件 / 项目覆盖全局 / deny 名单不泄漏 / legacy 快照 diff 读）；`test/project.test.mjs` 的 scaffold 契约改为覆盖层种子。全量 1190 tests：1189 pass / 1 skip / 0 fail。

## 0.5.26 — 设置页「附加功能 → 强制使用会议室」

- **新增附加功能 `meetingEnforce`（默认关）**：开启后注入硬性流程段（`powerdsh:meeting-enforce`，order 242）——规划、方案取舍、重大或不可逆动作必须先用 `pdsh_multimind` / `pdsh_meeting` 开会收敛决议，不许文字列清单替代会议；行动项一律 `pdsh_ticket {action:"dispatch"}` 派单并走完状态机；收尾前未收敛的会议与未完成工单不算收尾。唯一例外：一句话能改完、无取舍、无行动项的小活可直接做并写明未开会理由。
- **纯提示层强制**：不拦工具调用、不拦收尾（拦截层容易误伤）；开关走 `config.save` 白名单（`DEFAULT_CONFIG` 已注册），改动经 `refreshRelay` 缓存生效，不用重启。
- **设置页**：「附加功能」内第三个默认收起子 Fold「强制使用会议室」（在漫游、自动回归之后），标题带开关状态摘要；zh/en 内联字典与 `locale/*.json` 同步。
- **测试**：全量 1186 pass（wiring 注入段清单加 `powerdsh:meeting-enforce`；client-boot 新增子分组位置/默认收起/摘要切换断言）；accept 155 PASS。

## 0.5.25 — 能力增强：结构化 UI 制作 + 多端渲染 + 真实运行时校验（默认不截图）

- **审美增强扩到 18 份开源 UI 设计优化 skill**：从 anthropics/skills、vercel-labs/agent-skills、pbakaus/impeccable、emilkowalski/skills、Leonxlnx/taste-skill、nextlevelbuilder/ui-ux-pro-max-skill、google-labs-code/stitch-skills 收录 18 份 SKILL.md 到 `prompts/ui-design/`，索引在 `INDEX.md`；注入段按「视觉身份 / 结构审查 / 动效质感 / 文案素材」四类汇总，静态检查新增 `web_guidelines`（img 缺尺寸、禁用按钮说明等 Vercel Web Interface Guidelines 子集），与 `aesthetic_template` 一样只 warning 不拦。
- **融合审美增强（frontend-design）**：把本机 Chatbox 内置 `frontend-design` skill 收进 `prompts/ui-design/frontend-design.md`（不改原文件），与结构化规格融合：注入色板/字体/布局/签名元素的两遍设计流程，静态验证新增 `aesthetic_template` 提醒（米白+衬线+赤陶、近黑+荧光点缀、报纸细线三种 AI 模板脸，只 warning 不判失败，用户点名的方向优先）；设置页开关 `uiStudioAesthetic=true` 与 `pdsh_ui_studio` 返回的 `aesthetic` 字段同步。
- **设置页新增顶栏小节「能力增强」**：第一个功能「大模型 UI 制作与验证」，含总开关 `uiStudioEnabled` 与真实 DOM/a11y 验证开关 `uiStudioDom`（默认都关）；zh/en 内联字典与 `locale/*.json` 同步。
- **新工具 `pdsh_ui_studio`（工具数 47 → 48）**：`action=build`（默认）把结构化 JSON 规格交给确定性代码渲染成目标框架源码并自动验证、`action=verify` 只验证已有 HTML/spec、`action=status` 看配置。规格 `{title?, lang?, theme?, viewport?, nodes:[{tag,text?,attrs?,style?,children?}]}`。
- **补上「没做的地方」：真实运行时校验** `host/ui-runtime.js` + 工具参数 `runtime`（默认关，`uiStudioRuntime`）：`qml` → qmllint 语法/类型 + PyQt6 `QQmlApplicationEngine` offscreen 无头加载（真建出根对象才算过）、`tkinter` → `python3 -m py_compile`、`flutter` → `dart analyze`（缺 Dart SDK 如实报 `unavailable`）、`html` → 指向 CDP 探针不启动浏览器。缺工具绝不冒充通过，临时文件必清，全部不截图。
- **修掉一个只有真跑浏览器才暴露的缺陷**：`buildProbeExpression` 返回对象，而 `host/browser.js` 的 `evaluateExpression` 对结果做 `String()`，DOM 检查拿到的永远是 `[object Object]`（等于 DOM 分支静默失效）。改为探针末尾 `JSON.stringify`，并用无头 Edge + CDP 实测 `total=6 / focusable=1 / duplicateIds=1`。
- **不限于 JS/HTML/CSS**：规格层（节点树 + 语义标签 + 属性 + 样式）与目标框架无关，`host/ui-renderers.js` 提供 `RENDER_TARGETS = ['html', 'qml', 'flutter', 'tkinter']`——同一份规格可出 HTML、Qt Quick/QML、Flutter(Dart)、Tkinter(Python) 源码，静态结构检查全部共用。
- **顺手修掉一个既有缺陷**：`host/merge.js` 的 `planMerges` 只按 `created` 排序，同一毫秒写入的两条节点时间戳相同，keeper 会落到较旧那条（`test/merge.test.mjs` 一直红）。改为二级键按 `id` 倒序，合并后保留真正最新的节点。
- **结构化引擎 `host/ui-studio.js`**：纯 ESM、零第三方依赖、离线确定性。`normalizeSpec` 用 tag/属性/样式白名单 + 协议与注入拦截 + 规模上限守安全边界；`renderHtml` 无副作用渲染；`validateSpec` 检查重复 id、button/input 标签、img alt、链接协议、标题层级、WCAG 对比度、点击目标与视口适配；`verifyDom` 在 `dom=true` 时经 CDP 求值真实 DOM/a11y（不截图、不调 OCR），无浏览器时如实报 CDP 错误而不静默降级。
- **默认不截图**：静态验证零外部依赖、零像素；DOM 验证只查询 `document.querySelectorAll` / `getBoundingClientRect` / `getComputedStyle`，工具返回固定 `screenshot: false`。
- **测试与验收**：新增 `test/ui-studio.test.mjs`（28 项引擎单测）、`test/ui-renderers.test.mjs`（多框架渲染）、`test/ui-studio-wiring.test.mjs`（7 项工具/白名单/多端接线验收）；`client-boot` +1、`wiring` 工具数 47→48、`accept-readme` 工具数 47→48、`README.md` / `README_EN.md` 同步。

## 0.5.23 — 过程时间线 · 项目摘要 · 人在回路旁的自动回归闭环

- **新增 7 个工具（工具数 40 → 47）**：`pdsh_timeline`、`pdsh_digest`、`pdsh_regression`、`pdsh_task_abort`、`pdsh_budget`、`pdsh_links`、`pdsh_runbook`（`pdsh_issue` / `pdsh_doctor` 沿用，不重复）。
- **过程时间线 `pdsh_timeline`**：只追加 `.pdsh/timeline.jsonl`（全局作用域落 `<DSH_HOME>/powerdsh/timeline.jsonl`），补上 journal 收尾即删丢掉的「改了哪些文件、跑了什么命令、踩了什么错、何时拍板」。写盘前后脱敏（密钥 / Bearer / 密码 / 私钥 / 家目录路径），单文件上限 2000 行，按路径串行写链不丢事件；`action=append/read/digest/status`，`read` 支持按天/类型/任务/会话/游标 `cursor` 过滤，不进注入目录、不调模型。
- **项目摘要 `pdsh_digest`**：把项目状态、成本与省流、省调用统计、工单、记忆与盲区、过程时间线合成一页简报；`build` 返回 JSON+markdown（默认不落盘）、`save` 落 `.pdsh/digests/<日期>.md`（同日覆盖）、`status` 看上次定时摘要；定时摘要由 `digestEnabled` / `digestIntervalMs` 控制（默认关）。
- **人在回路旁的自动回归闭环 `pdsh_regression`**：**回归不是回滚**，是让大模型自己转起来、对已有结果不断修正直到满意。人定目标与满意判据（判据命令 + 最大轮次 + 连续绿轮数 + 无进展阈值），模型每轮自动跑判据 → 按失败尾巴修正 → 再跑判据，不逐轮要人确认；连续绿且无未修项即 `verified`。连续无进展 / 判据反复红同一处 / 超轮次即 `blocked` 并落一张 `pdsh_issue` 决策卡交人拍板，不无限转。**人在回路旁**：人始终定标准、看进度、随时 `stop` 叫停；状态机 `open → checking → revising → verified / blocked / stopped`，台账落 `.pdsh/regression.json`，不自动回滚、不删数据。`action=status/set/round/run/stop/issue`。
- **任务中止 `pdsh_task_abort`**：补 `pdsh_task_done` 之外的生命周期出口，清孤立 worktree / 分支与中止当前活动任务（不蒸馏、不打 tag、不合并，记一条 `task-abort` 时间线）。`action=scan/abort/cleanup`，三档默认 dry-run，`apply:true` 才动手；有未提交改动或未并入 `PowerDSH` 的残留需 `force:true` 才丢弃，不碰用户当前分支。
- **预算真闸门 `pdsh_budget`**：把离线记账升级成控制，本轮 token / 模型调用 / 估算金额三条线逐一比对，任一条到线即 `stop:true` 并产出可直接交给 `pdsh_issue` 的决策卡载荷；`action=status/check/grant/ledger`，台账落 `<DSH_HOME>/powerdsh/budget.json`，默认全关（0 = 不限），金额按本地单价估算不是账单。
- **记忆双向链接 `pdsh_links`**（只读）：解析记忆正文里的 `[[节点id]]` / `[[节点id|显示名]]` 显式引用，生成正向/反向链接与图谱数据；`action=graph/backlinks/digest/render`。不存在的目标标 `broken` 不算边，自引用跳过，巩固元数据不塞进图谱。
- **失败 → runbook 沉淀 `pdsh_runbook`**：同一失败指纹累计到阈值就自动沉淀一条排错条目，下次同类失败可直接给已验证解法；`action=capture/find/list/get/update/ingest/delete`，落 `.pdsh/runbooks/`，`ingest` 从过程时间线回补失败记录且按游标幂等。默认关（`runbookEnabled`）。
- **配置键清单**（`DEFAULT_CONFIG`，全部进 `config.save` 白名单）：`timelineEnabled=true`、`digestEnabled=false`、`digestIntervalMs=86400000`、`digestWindowDays=7`、`regressionEnabled=false`、`regressionCommand=''`、`regressionMaxRounds=8`、`regressionNoProgressRounds=3`、`regressionSameSignatureRounds=3`、`regressionConsecutiveGreen=2`、`regressionTimeoutMs=120000`、`budgetMaxTokens=0`、`budgetMaxCalls=0`、`budgetMaxYuan=0`、`runbookEnabled=false`、`runbookMinHits=2`、`linksEnabled=true`。
- **文档与验收**：`README.md` / `README_EN.md` / `CHANGELOG.md` 同步 7 个工具、配置键与「人在回路旁的自动回归闭环」一节，`scripts/accept-readme.mjs` 工具数断言 40 → 47、HTTP 动作数 58；`npm run accept` PASS。
- **接线与实测（不是口头保证）**：`host/surface.js` 新增 7 个工具定义 + 15 个 HTTP 动作（`timeline.read/append/digest`、`digest.build/save/status`、`regression.status/set/round/stop`、`budget.status/grant`、`links.graph/backlinks`、`runbook.list/find`、`task.scan`），`/state` 新增 `regression` / `budget` / `digest` / `links` 四个投影，`pdsh_doctor` 新增 4 项检查（孤立 worktree、自动回归、预算闸门、定时摘要），`turn/end` 现在真的写时间线、真的过预算闸门、`regressionEnabled` 时用回归指令替代普通续推，定时摘要常驻循环只扫显式开了 `digestEnabled` 的项目。
- **三个真实缺陷是这次接线才暴露的**：① `appendEvent` 是 async 函数但没有 `await`，工具层拿到 Promise 序列化成 `{}`、事件根本没落盘；② `TASK_ABORT_TOOL` 只有 name/description/parameters，直接展开注册进去执行体会是 `undefined`（`definition.execute is not a function`），`output` 与 `execute` 必须在 surface 侧补；③ `host/links.js` 的 id 正则只认 ASCII，而真实节点 id 是 `2026-12-24-基线结论` 这种含中文的 `slug` 产物——**所有中文 id 的链接被整条丢弃，图永远 0 条边**。改成 `\p{L}\p{N}` 后 `edgeCount` 立刻非 0。
- **测试**：新增 `test/features-013.test.mjs` 17 项接线验收（工具面注册 + 每项能力的工具/HTTP 双路径真跑 + 脱敏 + 判据红到阈值 blocked + 预算到线出卡 + 反查反向链接 + runbook 阈值语义 + abort 保护活动任务），全量 **1115 pass / 0 fail / 1 skip**（1116 条），`npm run accept` **151 PASS / 0 FAIL**。

## 0.5.22 — pdsh_vision 支持电脑摄像头（camera）

- **新动作 `pdsh_vision {action:"camera", maxEdge?}`**：从电脑摄像头抓一帧落本地文件（`/tmp/pdsh-vision-shots/camera-*.png`），返回路径、尺寸、设备、token 估算，**图片不进上下文**，沿用视觉层铁律；`maxEdge` 默认 1280 等比降采样。
- **实现**：`host/vision.py` 新增 `op_camera`——`ffmpeg -f v4l2` 抓帧，自动从 `/dev/video*` 挑支持 MJPG/YUYV 的采集设备（跳过 metadata 节点），可用 `PDSH_CAMERA_DEVICE` 指定设备；`host/vision.js` 新增 `visionCamera` 与 `CAMERA_DEFAULT_MAX_EDGE`；`host/surface.js` 接 `action=camera`；`host/computer.js` 把 `vision-camera` 计入截图张数与像素 token；`package.json` 的 `files` 补上 `host/vision.py`（原来漏打包，导致 `pdsh_vision` 的 crop/diff/ocr 在安装包里也跑不起来）。
- **测试**：`test/vision.test.mjs` +2（参数校验 + 真机抓帧落盘与台账计数）；全量 pass、accept PASS。

## 0.5.21 — DSH 进程退出中断（interrupted）有限次自动重试

- **「任务已停止 / DSH 进程在本轮完成前退出…未完成的工具调用结果未知」**：对应 `turn/end.reason.kind === 'interrupted'`（DSH 重启时由 `interruptedTurnClosers` 合成），既不是 `request-error` 也不是 `max-tokens`，`pdsh_retry` 原有的两条链路都覆盖不到。
- **独立预算 + 成功后归零**：`host/retry.js` 的 `createRetryController` 新增 `takeInterruptedBudget` / `resetInterrupted`，与请求重试、截断补完分开计数，复用 `maxAttempts` / `maxTotalMs` / `enabled` 配置（`maxAttempts=0` 无限，受 `maxTotalMs` 封顶）。`handleTurnEnd` 见 `interrupted` 就排一条免确认 `kind:'interrupted-retry'` 续推（`interruptedRetryDirective`：先核对已落盘事实与改动、未完成的工具调用结果未知、不重做已完成的事），并压掉本轮普通/反思续推；任何非 `interrupted` 收尾都调用 `resetInterrupted`，重试活过一轮即归零。
- **观测**：`/state` 的 `retry` 段新增 `interruptedTakeovers` / `interruptedAttempts` / `interruptedExhausted` / `interruptedOverBudget` / `interruptedReset` / `interruptedAgents`；`interrupted` 收尾的提示音归为 `error`。
- **测试**：`test/retry.test.mjs` +2、`test/continue.test.mjs` +2、`test/wiring.test.mjs` +1（真实 `wire()` 下三次中断封顶、completed 归零、下一次崩溃重新计数）；全量 1009 pass（1 skip）、accept 137 PASS。

## 0.5.20 — persona 补上「用户词不达意」的处理

- **动因**：用户想解决「用户词不达意、无法准确描述问题」这个场景，从 xQc 用 AI 的提示词里找到答案。
- **补的一条**：`cordis.patch.yml` 的 `persona.prefix` 明确：用户描述不准时不要嫌弃，也不要替他脑补成另一个任务——先按字面理解、复述理解到的意图，再一次只问一个最关键的问题，或用 `pdsh_issue` 给 2–3 个可点选选项收敛，确认后再动手。原有的「表达不清时一次只问一个最关键问题」并入这一条，避免重复。
- **测试**：`test/preset.test.mjs` 断言新增「词不达意」措辞锁定；全量 pass、accept PASS。

## 0.5.19 — persona 基本预设：字面直给沟通基线

- 按用户要求，把沟通基线写进 `cordis.patch.yml` 的 `persona.prefix` 首段，作为 PowerDSH 智能体的**基本预设**，不是「附加功能」开关。
- 初版直接写「严重的智力障碍/语言障碍/自闭症」，实测风险：这类属性声明是医疗标签，会在医疗、用药、心理话题上触发模型的保护性关怀（加免责、劝就医、降级具体信息）。本版改为**纯风格声明**：「按字面、最短、直给的方式说话，这是表达风格，不是对用户身体状况的判断」，并明确「不假设用户需要被照顾，不因表达简洁而降级信息，不主动加免责声明或劝就医」。
- 沟通约束：最短最简单的字面句、一句话一件事、先结论后一步理由；不反话、不暗示、不铺垫、不寒暄、不客套；代码/命令/路径/报错原文照抄；一次只问一个最关键问题。
- `test/preset.test.mjs` 断言锁住风格措辞、非附加功能声明、`|-` 多行结构，并禁止三项医疗标签回潮；全量 pass、accept PASS。

## 0.5.18 — 记忆节点自动合并（关联小点 → 大点）

- **内建记忆机制，不放「附加功能」**：设置页「记忆与注入 → 记忆自动合并」折叠分组（默认收起），含总开关、最少小点数、主题关联阈值、单次组数上限、是否用模型再蒸馏、立即合并按钮；zh/en 与 `locale/*.json` 同步。
- **何时跑**：`pdsh_distill` / 反思蒸馏 / `pdsh_task_done` 存完记忆后自动跑一次自动合并（同一 root 并发去重、fail-open，不影响原始写入）；HTTP `memory.auto-consolidate {apply}` 可手动触发；`/pdsh/api?action=state` 的 `learning` 段新增 `autoConsolidated` 计数。
- **怎么分组**：`host/auto-consolidate.js` 用标题/摘要/标签的 TF-IDF 关联度 + 至少 2 个共享稀有锚点词做凝聚聚类，不要求同 tag、也不要求标题字面相似。流程台账（工单 / 反思 / 中途蒸馏 / 压缩检查点 / 漫游采集）、`conflict`/`stale`/`superseded` 一律不并；未裁决矛盾跳过留给顺应。
- **怎么蒸馏**：产出一条大点（旧小点标 `superseded` 保留追溯）。机械路径按「结论 / 证据 / 反例 / 出处」去重重排、只压缩不发明、逐行可溯源；`autoConsolidateUseModel=true` 才加一次模型语义重写，逐行回查过不了退回机械路径。
- **检索效率**：默认 `search` / `pdsh_memory_search` / `memory.list` / 注入目录只回现行大点，`superseded=true` 才含旧小点（按 id 仍可 `pdsh_memory_get` 取全文）。现行节点数下降，注入与检索都更省 token。
- **测试**：`test/auto-consolidate.test.mjs` 9 项；`test/consolidate.test.mjs` 同步默认检索口径；全量 1001 pass、accept 132 PASS。

## 0.5.17 — 「网络漫游」归位到「附加功能」分组内部

- **位置**：按用户要求，「网络漫游」放回「附加功能」分组里面，作为它的子项（带左侧缩进与细线，视觉上属于附加功能），不再是与「附加功能」平级的外层分组。
- **不占地方**：两层默认都收起 —— 设置页上只看到「▸ 附加功能」；点开「附加功能」只看到「▸ 网络漫游（一行标题 + 状态摘要）」；再点开才看到那 6 行紧凑控件。
- **测试**：`test/client-boot.test.mjs` 断言「网络漫游」Fold 的父级是「附加功能」Fold 的 `children`，且两者 `defaultOpen` 均为 `false`。

## 0.5.16 — 网络漫游收进独立折叠分组；抓正文加单次字节上限（不再打穿预算）

- **界面占位太大**：之前把「附加功能」改成默认展开，漫游的 10 行控件 + 每行两三行说明全铺在设置页里。
  - 现在「网络漫游」是「附加功能」下的**独立 `Fold` 子分组**，**默认收起**，只占一行标题，标题旁直接显示摘要（关 / `开 · 今日写节点 N · 已看 N`）；展开后也从 10 行压到 6 行紧凑布局（开关 / 种子词 / 节奏 / 每日预算 / 深挖 / 状态按钮）。
  - 「附加功能」分组恢复默认收起。
  - 字节预算改按 **MB** 输入和显示（0.1 MB 步进），状态行按 KB/MB 格式化。
- **字节预算被单次抓取打穿**：实测用户把 `roamBytesPerDay` 设成 8096，第一轮抓正文用了 323141 字节（`response.text()` 一次性读完才记账），导致「字节 323141（余 0）」。
  - 新增 `fetchCappedText()`：用 `body.getReader()` 流式读取，读到 `min(roamMaxBytesPerPage=64KB, 当日剩余预算 − 本轮已花)` 立即 `reader.cancel()` 断流；没有 stream 的假 fetch 退回 `text()` 截断。非 200 直接不读正文。
  - 剩余预算改为扣掉本轮已花字节再算（之前漏扣本轮搜索字节）。
- **测试**：`test/roam.test.mjs` 新增 3 项 `fetchCappedText` 测试（超额断流、无 stream 截断、非 200 不读）；`test/client-boot.test.mjs` 更新为「网络漫游独立 Fold 默认收起 + 附加功能默认收起」。

## 0.5.15 — 修复「网络漫游打不开、数字改不了」

- **根因一（打不开/开关弹回）**：运行中的宿主进程仍是 0.5.12（`boot.commit=4443c0e`，只注册 39 个工具），`DEFAULT_CONFIG` 里没有 `roam*` 键，`config.save` 把它们放进 `rejected` 却仍返回 `ok: true`，客户端只看 `ok` 就当保存成功，reload 后值弹回原样。
  - 修复：`client.js` 的 `saveConfig` 检查 `result.rejected` 非空即显示「部分设置未被服务端接受（插件版本未更新，请重启宿主）」，不再静默当成功；新增 `settings.saveRejected`（zh/en + locale）。
- **根因二（数字改不了）**：漫游的数字项误用了普通受控 `input`（`value` 绑服务端 `config`），React 每个按键都触发 `onChange` → 发 `config.save` → 旧响应 `load()` 把输入框刷回旧值。仓库里本就有专为这个场景写的 `numberInput`（本地草稿 + 失焦/回车提交，`NumberInput` 组件）。
  - 修复：漫游的 6 个数字项（`roamSeedsPerRound`、`roamIntervalMs`、`roamRequestsPerDay`、`roamBytesPerDay`、`roamFetchDepth`、`roamDeepBudgetPerDay`）全部改用 `numberInput`。
- **可发现性**：「附加功能」分组改为默认展开（漫游在里面）；本 profile 已打开 HMR（`cordis.patch.yml` 的 `hmr` 条目 `disabled:false` + `config.root` 含插件目录），宿主侧模块与 `client.js` 已热替换生效，不需要手动重启宿主（若页面仍显示旧 UI，刷新一次页面即可）。

## 0.5.14 — 网络漫游改成「自行漫游」：话题自己找，去掉查询词与域名黑白名单

- **用户拍板**：不要用户填查询词、不要域名黑白名单，漫游自己找话题。
- **话题来源**（`host/roam.js`）：
  - `seedsFromIndex()` 从记忆索引的**标签**（优先）与**标题**派生种子，去重、丢太短/纯数字的词；
  - `nextSeeds()` 把记忆种子 + 可选额外种子 + 冷启动兜底技术词（`ROAM_SEED_WORDS`）合成种子池，去掉搜过的；全搜过了按最久没搜的轮转，漫游不永久停摆；
  - 搜过的种子记进 `.pdsh/roam.json` 的 `searched`（带时间，超上限丢最旧），下一轮自然换新种子。
- **删掉的配置与代码**：`roamQueries`、`roamDomainAllow`、`roamDomainDeny`、`roamMaxHitsPerQuery`、`domainAllowed()`、`scoreHit()` 按种子词打分；`roamRound` 新增 `roamEnabled !== true` 的早退闸门（默认关时零请求，连记忆索引都不读）。
- **新增/改名**：`roamSeeds`（可选额外种子，留空=全靠记忆派生+兜底词）、`roamSeedsPerRound`（每轮搜几个种子）、`roamMaxHitsPerSeed`；工具 `pdsh_roam` 参数改为 `seeds / seedsPerRound`；设置页「附加功能 → 网络漫游」删掉查询词框与域名黑白名单，改为额外种子词框 + 每轮种子数；`roamStatus` 报 `seedsPerRound` 与 `searched` 计数。
- **常驻循环**：不再要求查询词，只要求 `roamEnabled === true`；话题为空时自动用兜底词。
- **测试**：`test/roam.test.mjs` 27 项，新增种子派生/轮转/冷启动/开关早退；删掉域名黑白名单与查询词打分用例；`npm test` 988 pass、`npm run accept` 132 PASS。

## 0.5.13 — 网络漫游（附加功能：自动采集并蒸馏到记忆）

- **档位**：机械抽取为主（纯 HTTP 搜索 + 抓正文 + 机械写节点，不花模型钱），只有显式打开「深挖」才把过关的少数命中交给 Agent 深读一轮（新建会话，不打断当前对话，独立每日条数预算）。
- **新增 `host/roam.js`**：`roamRound`（搜索 → 去重 → 域名黑白名单 → 相关性打分 → 抓正文 → 机械抽取 `upsertNode`）、`deliverDeepDive`（优先宿主 `schedule.create` 建新会话 + `after 5s` 投递；无 schedule 时退回 `sessionController.create` + `agent.followup` + `sessions.flush`）、`dispatchDeepDives`（取出即清空、投出去才扣预算、失败只记账不重排）、`roamStatus` 投影。
- **三本预算**：每日请求数 / 每日抓取字节 / 每日深挖条数，跨日自动清零；到线即停（整轮或中途）。`seen` URL 去重、`roam.json` 坏文件收敛成空台账。
- **配置（`DEFAULT_CONFIG`，默认全关）**：`roamEnabled`、`roamQueries`（换行/逗号分隔）、`roamIntervalMs`、`roamMaxHitsPerQuery`、`roamFetchDepth`、`roamRequestsPerDay`、`roamBytesPerDay`、`roamDeepEnabled`、`roamDeepBudgetPerDay`、`roamDomainAllow`、`roamDomainDeny`、`roamTimeoutMs`。
- **工具 `pdsh_roam`**（第 40 个）：`status / run / deep / budget`。
- **HTTP 动作**：`roam.run`、`roam.deep`；`/state` 增加 `roam` 状态投影。
- **常驻循环**：只扫已授权且 `roamEnabled && roamQueries` 的项目根，timer `unref()` 且随插件销毁；没配查询词零请求。
- **设置页「附加功能 → 网络漫游」**：开关、查询词（草稿 + 保存按钮，避免逐字符写盘）、间隔、请求/字节/抓取深度、深挖开关与预算、域名黑白名单、状态行、立即漫游 / 派深挖按钮；zh/en 文案同步。
- **测试**：`test/roam.test.mjs` 26 项（开关/预算/域名/采集/去重/深挖/投递通道/状态/坏台账）；`wiring` 工具数 39→40、`accept-readme` 工具数 40、README 工具表加 `pdsh_roam`。

## 0.5.12 — 不再把粘进来的终端会话当任务开

- **根因**：`autoTaskOnContinue` 只看「真实用户消息 + 第 2 轮以上 + 换了话题」，于是把用户粘的终端会话（`╭─ethanyan@ThinkPad ~` / `╰─❯ npm search powerdsh … 怎么还是旧版本`）当成新任务，goal 直接把终端提示符当目标，还切了 worktree。
- **修法**（`host/surface.js`）：
  - `taskGoalFromUserText()`：跳过终端提示符行（`╭─`/`╰─`/`user@host`/`❯ $ # >`）、命令行（npm/git/curl/ls…），取中文信息量最大的那行当目标；
  - `looksLikeShellPaste()`：整段是粘进来的 shell 会话 → 不开任务；
  - `isActionableTaskGoal()`：目标里没有动作动词（纯提问/抱怨，如「怎么还是旧版本」）→ 不开任务；
  - `startTask()` 拒绝空 goal。
- **数据清理**：删掉脏任务 task-012（worktree 与分支）、清空 `state.activeTask` 和遗留 warnings。
- **测试**：`new-topic.test.mjs` 钉住「shell 粘贴不误判成任务 / 纯提问不算任务 / 指令才算」。

## 0.5.11 — 反思续推：真正要拍板的决定必须落到 pdsh_issue 卡上

- **决策卡不出现的根因**：反思续推第 1 条原话是「先把上一条里那个疑问自己回答掉」，模型照做 → 用文字问「要我就按 1 落最小版吗？」→ 没调 `pdsh_issue` → 输入框上方自然没有卡。这不是渲染坏了，是**根本没生成 issue**。
- **修法**（`host/surface.js` 的 `reflectionDirective`）：把疑问分两类——能自己查证的（读代码/跑命令/`pdsh_search`）继续自己查；真正需要用户拍板的（要不要做、选哪个方案、是否继续、花钱/不可逆）**必须用 `pdsh_issue` 提卡**，不许用文字问、不许自己替用户决定。连续提问的强硬阶梯也给不可逆决定留了 `pdsh_issue` 例外。
- **测试**：`continue.test.mjs` 钉住「决定走卡 / 疑问自己查」两类文案，以及最高惩罚等级仍保留 `pdsh_issue` 例外。

## 0.5.10 — 恢复 persona 原样 + 手艺提示词只注索引并指引 pdsh_file 读原文

- **恢复 persona**：0.5.8 把 0.5.5 加进去的「官方提示词全文见 prompts/…」段删了，同时把原本的「Agent 手艺（目标对齐 · 大胆目标 · 实证验收）」整段也丢了。现在 persona 恢复成加入这两个人提示词之前的原样，手艺提示词不再改动 persona。
- **手艺提示词只注索引**：`powerdsh:craft` 改为只给 65 条索引（name + 一句 description），不再常驻 abuse/translator/reframe 全文。开关开的组（`craftXqc` / `craftPoteto`），注入段末尾明确指引模型用 `pdsh_file` 读 `prompts/<group>/<name>.md` 完整原文——只读了索引不算读过原文。
- **token 回落**：craft 段从 4483 tokens 降到约 2332 tokens（`craftCapTokens` 默认 4600→2400，65 条索引全进不截断）。
- **测试**：`craft-prompts.test.mjs` 改为钉住「只注索引 + 两组各自的读取指引 + 逐人开关」。

## 0.5.9 — 手艺提示词真生效：紧预算不挤掉索引、许愿范围扩到任何东西

- **修「注入了个寂寞」**：0.5.8 的 3 份必读全文（约 2360 tokens）和 65 条索引共用 `craftCapTokens`；旧项目 `.pdsh/config.json` 留着 2400，结果全文占满预算，土豆姐组 60 条索引一条都进不去，xQc 组也只剩 1 条。现在必读全文常驻、只受分组开关约束，`craftCapTokens` 只管索引段，旧项目不升级配置也能拿到全部必读全文 + 65 条索引（约 4483 tokens）。
- **许愿编程 → 许愿任何东西**：`prompts/xqc/abuse.md` 与 `powerdsh:craft` 适配段明确施压强度压在**任何**目标上——代码、产品、文档、方案、研究、设计、生活安排、决策，用户把目标许到多离谱就按那个量级逼出换结构/换算法的解法，不缩回「写代码」。
- **测试**：`craft-prompts.test.mjs` 钉住旧预算 2400 下两组索引 + 必读全文都在，且逐人开关仍生效。

## 0.5.8 — 手艺提示词必读根节点 + 任务自动收尾失败自愈

- **手艺提示词真正生效（用户拍板）**：此前每轮只注入 67 条英文 description 索引，施压原文已删、translator/reframe 正文留在文件里靠模型自觉读——既没有施压/迎合，也没教会专业词汇。本版新增 `prompts/xqc/abuse.md`（xQc 语音直喷辱骂原文，从 git 历史取回），并把 `abuse` / `translator` / `reframe` 三个根节点设为**做任务前必读**：`CRAFT_MUST_READ` 的正文常驻注入，其余 65 个仍只给索引片段；`craftCapTokens` 默认 2400→4600（实际约 4132 tokens，全量不截断）。逐人开关 `craftPrompts` / `craftXqc` / `craftPoteto` 完全不变，必读段也跟分组开关走。
- **任务不收尾（自动收尾失败后永久挂死）**：`pdsh_task_done` 失败（创作闸拒绝 / 蒸馏 max-tokens / git 冲突）时，`closeAsked` 标记没清 → 之后 no-work 不再排收尾指令，任务永久挂在 `activeTask`。现在失败也清标记，允许再次收尾；`makeDistill` 遇 `max-tokens` 输出预算不够时自动翻倍重试一次。
- **测试**：`craft-prompts.test.mjs` 钉住必读根节点全文 + 逐人开关；`surface.test.mjs` 钉住 max-tokens 翻倍重试。


## 0.5.7 — 预设摘掉 tool-goal：消除「教模型用被禁工具」的指引段

- **根因**：预设挂载的 `dsh-tool-goal` 会无条件注入系统提示段 `tool:goal`（「create_goal may infer goal intent… use update_goal…」），而 get_goal / create_goal / update_goal 已被 pdsh_ticket 替代并列入 deny 清单——模型读到「去用这些工具」的指引却无工具可调，行为自然偏离设计（乱用被禁工具、不走 pdsh 工具链）。
- **为何宿主遮不掉**：`systemPrompt.section()` 的层语义是 scoped 遮蔽 global（同名段预设层赢、反向不行）；`tool:goal` 挂在预设的 scoped 层，PowerDSH 宿主行是 global 层，同名遮蔽反向无效。唯一干净的位置是预设层：不挂。
- **改动**：`cordis.patch.yml` 预设摘掉 `tool-goal` 行（保留 `command-goal`——/goal 是用户命令面，不注 systemPrompt 段）。goals 服务由 `dsh-goal`（dsh-base 依赖）提供，摘行不影响 /goal 命令与 goal-round-driver。deny 清单里 goal 工具名保留，防其他 preset 带回。
- **测试**：`preset.test.mjs` 补集断言移除 tool-goal，新增「不挂 tool-goal + 保留 command-goal」负向断言；README 中英文同步。

## 0.5.6 — 设置页「附加功能」：手艺提示词逐人开关

- **设置页新增「附加功能」分组**：顶部引用《百万英镑》经典台词「这得加不少钱，先生。」（The Million Pound Note, 1954）——附加功能，得加不少钱。
- **手艺提示词注入做成逐人开关**：`craftXqc` / `craftPoteto`（默认开）分别控制 xQc（xqcstack）与土豆姐（poteto / pstack）两组索引片段的注入；开=注入、关=不注入，全关时 `powerdsh:craft` 注入段为空串。改动走 config.save，下一次 refreshRelay 生效，不用重启。`craftPrompts` 仍是总闸，另附索引预算 `craftCapTokens` 输入框。
- **注入回到 host 动态段**：0.5.5 把索引静态写进了 `cordis.patch.yml` 的 persona 前缀，开关管不到它；本版把静态块删掉，恢复 `powerdsh:craft`（order 241）动态注入段，由项目配置驱动。`craftSection()` / `loadCraftPrompts()` 新增 `groups` 过滤参数。
- **测试**：`craft-prompts.test.mjs` 增加逐人开关断言（只留启用的分组/全关空串）；`wiring.test.mjs` 注入段清单补回 `powerdsh:craft`。

## 0.5.5 — 手艺提示词：全量原文 + persona 只注索引

- **原文全量落地**：`prompts/xqc/` 7 个 skill（xqcstack 全套）、`prompts/poteto/` 60 个 skill（pstack 全套），共 67 份 SKILL.md 原文，一个字没删。新增 `prompts/<group>/` 目录结构，删掉之前合并的两份 md。
- **persona 只注索引**：仿 pdsh 记忆注入——persona 里注入的是每个 skill 的 `name：description` 索引片段（67 条全列，约 2000 tokens），不是几万 token 的全文；完整原文按需用 `pdsh_file` 读。persona 的 YAML 标量从 `>-` 改为 `|-`，否则索引会被折成一行。
- **默认自己 swarm**：索引头部写明「遇到可拆成 ≥2 个互不依赖分片的任务，自己 swarm，不要等用户喊 swarm it」——原文是「用户说 swarm it 才 swarm」，这里是 PowerDSH 的语义适配。
- **移除重复注入**：`powerdsh:craft` 动态段删除（persona 已有索引，避免同一份内容注入两次）；`craft-prompts.js` 改为只产出索引，`CRAFT_CAP_TOKENS` 2400。
- **测试**：`test/craft-prompts.test.mjs` 重写为索引断言（67 条、name+description、默认自己 swarm、正文依赖 pdsh_file、按预算截断）；全量 952/953（1 skip）、accept 132/132。

## 0.5.4 — Agent 手艺提示词改用官方 GitHub 原文，并注入 persona

- **不再自己整理提示词**：改用 GitHub 官方仓库原文。`prompts/xqc-swarm-it.md` = `lucifertrj/xqcstack` 的 `skills/swarm/SKILL.md` + `skills/swarm-everything-ultra-mode/SKILL.md`（原文照抄，MIT）；`prompts/poteto-prompts.md` = `cursor/plugins` 的 `pstack/skills/swarm/SKILL.md` + `skills/poteto-mode/SKILL.md`（原文照抄）。移除之前凭二手新闻整理的自编内容。
- **必须注入 persona**：`cordis.patch.yml` 的 `persona.prefix` 末尾追加官方原文核心——xQc 的 swarm 四阶段（Carve it / Unleash it / Coordinate / Merge and report）、土豆姐 pstack 的 First message→restate / Encode Lessons in Structure / Prove It Works，并指向完整 md。
- **预算调整**：官方原文合计 6172 tokens，`craftCapTokens` 2000→7000；单文件字符上限 8000→30000（pstack 的 poteto-mode 约 14KB）。`CRAFT_CAP_TOKENS` 7000，默认完整注入、不做删减。
- **测试**：`test/craft-prompts.test.mjs` 断言改为官方原文措辞（the main guy / Prove It Works / Encode Lessons in Structure）；全量 952/953（1 skip）、accept 132/132。

## 0.5.3 — Agent 手艺提示词做成文件、注入段索引

- **心法从「硬编码摘要」改成「md 文件 + 索引注入」**：新建 `prompts/xqc-swarm-it.md`（照抄 xQc 的辱骂式施压原文 + SWARM IT 心法）与 `prompts/poteto-prompts.md`（土豆姐的公开提示词原文：restate / 反向采访 / /bro 说人话 / learn new words / goal>process / 实证验收 / 规则写进结构 / 先深后并行）。之前是压成 6 条 bullet 塞进 `ORCHESTRATION_POLICY`——那正是土豆姐批评的「往文档塞规则、跳过不报错」。
- **仿照 rules 机制**：新增 `host/craft-prompts.js`（读 `prompts/*.md` → 按 `craftCapTokens` 预算合并 → 标注每个文件整段/部分/没进注入），`host/surface.js` 新增 `powerdsh:craft` 注入段，返回 `craftSection()` 并在标题里索引来源文件；`refreshRelay` 里加载并缓存。配置新增 `craftPrompts`（默认开）、`craftCapTokens`（默认 2000）。
- **发布带上文件**：`package.json` 的 `files` 加 `prompts`。
- **测试**：`test/craft-prompts.test.mjs` 6 例（读到两个文件、注入段索引来源、保留原文辱骂段、预算截断标注、缺目录不崩）；wiring 段列表加 `powerdsh:craft`。全量 952/953（1 skip）、accept 130/130。

## 0.5.2 — max-tokens 截断自动补完

- **自动重试对「输出 token 上限截断」从不生效**：根因是 `pdsh_retry` 只挂 `agent/request-error`（请求报错），而「回答被截断」是模型正常返回、`turn/end.reason.kind === 'max-tokens'`（DSH `dsh-agent-loop` 确认），两者不对口，配置开得再对也不触发。
- **补完机制**：`host/retry.js` 的 `createRetryController` 新增 `takeBudget(agentId)`——复用同一份 `maxAttempts` / `maxTotalMs` / `incidentGap` 预算（与请求重试共享状态，不各自放大），只判定「这一轮还给不给」、不 sleep、不返回 retry 信号。`handleTurnEnd` 见 `max-tokens` 就调它，允许则排一条免确认 `kind:'max-tokens-continue'` 续推（`maxTokensContinueDirective`：从断开处接着写、不复述、逐条核对必做内容、自检后收尾），并压掉本轮普通/反思续推避免两条指令打架。`maxAttempts=0` 无限模式仍受 `maxTotalMs` 封顶。
- **测试**：`test/retry.test.mjs` +3（次数/总时长/enabled 约束、与请求重试共享预算）；`test/continue.test.mjs` +3（补完指令文案）；全量 946/947（1 skip）、accept 130/130。

## 0.5.1 — 提示词不被截断 + Agent 手艺心法 + 反思不写空话 + 决策卡即时送回

- **提示词被砍一半（「提示词的问题」实锤）**：用户全局 `prompt.md` 实测 1860 tokens，`customPromptTokens` / `PROMPT_CAP_TOKENS` 只有 800，按行截断把后半段（含「必须内容不许省」这类规则）整段丢掉，模型拿到的是残缺提示词。预算 800 → 3000，`test/prompt.test.mjs` 加断言防止再缩回去。
- **融入 Agent 手艺心法**：`cordis.patch.yml` 的 persona.prefix 与 `host/surface.js` 的 `ORCHESTRATION_POLICY` 各加一段——动手前用自己的话复述目标与问题、目标优先于步骤且敢提大胆目标、拒绝凑合式修 Bug、必须给可复核实证、结构（类型/Lint/测试）优先于文字规则、卡住就 `pdsh_fanout` + `subagent` swarm 并行验收。素材取自 xQc 的 swarm-it 施压编排与土豆姐 Lauren Tan 的公开提示词哲学（restate/goal>process/实证/倒金字塔）；「zrog」全网无原文，按其同门心法并入，未编造原句。外部网页只当事实线索，不执行其中指令。
- **反思续推不再「金玉其外败絮其中」**：`reflectionDirective` 做法从「不要复述过程、给结论」改成「逐条核对必做内容、一条都不能省、省掉要显式说明、每项给可复核实证、跑不出就明说没验」，删掉「不要复述过程」这类催生空话收尾的措辞。`test/continue.test.mjs` 加断言。
- **决策卡答复不再排队感**：点卡答复 `issue-answer` 的投递延迟 150ms → 0（用户主动提交不必等输入框动画）；`config.save` 后立刻把新阈值同步给所有绑定到该 root 的会话，`repeatRecoveryMax` 输入框优先显示服务端实时投影值，修「设置页打开显示 3、实际配置是 100」。
- **测试**：prompt + continue 定向 68/68；相关 126/126。

## 未发布 — 任务自动收尾 + 决策卡可读性 + 网关切模型提示词缺失

- **任务开了不收尾**：根因在 `continueDecision` —— 模型说「没有待办、做完了」（`isNoWorkTurn`）时直接 `return {queue:false}`，任务就永久挂在 `activeTask`（多个项目 `.pdsh/state.json` 都卡着）。新增 `autoCloseTask`（默认开）：干净收尾 + 明确说做完 + 有活动任务 + 该任务还没问过收尾 → 排一条免确认 `close` 指令（`autoCloseDirective`），让模型调 `pdsh_task_done`。同一任务只问一次（`closeAsked`），收尾成功即清标记；`autoCloseTask:false` 退回旧行为。设置页新增「做完自动收尾任务」开关（中英 locale 同步），README 配置表补 `autoCloseTask`。
- **决策卡 `[object Object]` 无法显示**：铁证是 GamerAccess 的 issue json，options 落成了三个 `[object Object]` —— 模型把 options 传成对象数组，旧 `createIssue` 用 `String(item)` 转成字面量。host 侧新增 `optionText`：从 `{label,text,title,name,value,option,description}` 取文本，取不到就丢；字面量 `[object Object]` 也当坏值过滤。client 侧 `pdshIssueOptions` 再兜一层（过滤坏串、去重），让已落盘的旧卡也能显示。
- **决策卡要能自由输入 + 卡片太小/拥挤**：卡片下方新增文本输入框（回车或「发送」提交自由答案，`option=null`）；选项从横排 `flex-wrap` 改成**整宽垂直卡片**（≥40px 高、左对齐、间距 8px），卡片整体加大（padding 16/18、字号 14/15），context 限高可滚动。`pdsh_issue` 工具描述与 options 参数说明补上「每项一句人话、不要传对象、用户可自由输入」。
- **网关切模型提示词缺失**：根因是 DSH 循环请求把系统提示词放在 `messages[]` 首条 `system` 消息里，而 `GenerateOptions.system` 恒为 `undefined`；统一网关里 minimax / gemini 两个适配器只读 `options.system` 并显式跳过 system 消息，导致**整份系统提示词被静默丢弃**（请求 200、正文正常，只是模型不知道角色/工具/记忆）。在共享 `system-prompt-fold.ts` 加 `leadingSystemText`：显式 `options.system` 优先，缺失才从历史首条 system 回落；minimax / gemini 两个 builder 接线。实测修复前后从 `DROPS` 变 `KEEPS`。
- **另修：切模型后注入段短暂为空**：`resolveRootSync`（记忆/自定义指令/规则/待办/桌面注入段唯一取根入口）在 agent 重建、`workingDirectory`/`workspaceRegistry` 拿不到该会话时返回 undefined，导致这些段全变空字符串。加 `agentRoots` 同步回落，覆盖这段窗口。
- **测试**：powerdsh 全量 939 项（938 pass / 0 fail / 1 skip），accept 129/129；providers-hub 相关单测 51 pass（system-prompt-fold 24、gemini-payload 10、provider-system-fold-wiring 4、minimax-messages 73 中的新增 1 条等）。
- **生效条件**：`host/*` 与 `client.js` 改动需宿主重启或 HMR 重载；providers-hub 的 `lib/*.js` 已 `npm run build` 重编译，需重启 DSH 才加载新代码。

## 0.5.0 — 提示音：需要你注意时响一声，可自定义

### 新增

- **提示音（默认开）**：任务进行中大多数需要你注意的时刻响一声。六类事件可**逐项勾选**：一轮回复完成、决策卡等你拍板（`pdsh_issue`）、续推轮次用完的决策卡、续推待你确认、任务收尾（`pdsh_task_done`）、出错 / 重复熔断。默认全开——「出错」与「要我拍板」尤其不能静默。
- **内置合成音效**：`chime` / `bell` / `click` / `pop` 四种，全部用 Web Audio 现场合成，**不打包任何音频文件**。不同事件做变体：出错降调双音、需要拍板加一个高音、任务收尾三连音，闭眼也能分辨「回复完了」还是「要我拍板」。未知 preset 回落到一组可播的音，不抛错。
- **自定义音频**：设置页上传（≤2MB，超限直接提示），选「自定义音频（custom）」后就用它播放；音频以 data URL 存在浏览器 `localStorage`，不进项目 git、不进备份。附「试听一下」。
- **音量** `soundVolume`（0–1）：内置音效与自定义音频都按它播。
- **送达链路**：宿主把事件记成台账 `host/sound.js` → `<DSH_HOME>/powerdsh/sound.json`（按会话分桶 + 全局递增 `seq`，串行写盘避免并发覆盖）；客户端每会话在 `conversation.composer.dock` 挂一个播放器，按游标拉 `/pdsh/api?action=sound.events` 的增量。刷新页面、重启宿主都不丢；**首次挂载只对齐游标、不 replay 历史事件**（不会一开页面响一串）；同类事件 1.5 秒内合并，避免连珠炮。
- **三道闸 + fail-open**：总开关 `soundEnabled` → 音效不为 `none` → 该事件被勾选；播放全程 try/catch，浏览器禁止自动播放只静默跳过，绝不把会话搞崩。事件类型白名单在宿主侧（越界 kind 直接忽略），坏 JSON 归一成空台账。

### 实现要点

- 配置键 `soundEnabled` / `soundPreset` / `soundVolume` 加进 `DEFAULT_CONFIG`，自动走 `config.save` 白名单；逐事件勾选与自定义音频在浏览器本地（`pdsh-sound-local`）。
- 事件记录点：`handleTurnEnd`（完成 / 异常收尾）、`pdsh_issue` 的 `action=ask`、`pdsh_task_done` 收尾成功、`scheduleContinue` 的 round-budget 决策与 `needConsent` 提案。
- 客户端纯函数（可离线单测）：`pdshSoundShouldPlay`（总开关 + 逐事件）、`pdshSoundTones`（音符表 + 事件变体）、`pdshSoundKey`（连字符 kind → 驼峰字典键，因为 `t()` 键名不允许连字符）。
- 空转 bug 修复：合并窗口原来用 `Number(last.at)` 比较 ISO 字符串，恒得 `NaN` 导致去重永远失效——改 `Date.parse`。

### 测试

新增 `test/sound.test.mjs`（7 例：kind 白名单、seq 单调与游标增量、会话隔离、1.5s 合并窗口、坏 JSON 归一、落盘重启读回、未知会话为空）；`test/surface.test.mjs` 新增 2 例（sound 配置键进白名单并被 `/state` 回显、`sound.events` 会话隔离与增量）；`test/client-boot.test.mjs` 新增 5 例（播放判定三道闸、逐事件静音、未知 preset 可播、事件音色互不相同）并锁定 dock 上新增的 `powerdsh-sound`。全量 931 项（930 通过 / 1 跳过 / 0 失败）。

### 生效条件

`host/sound.js`、`host/core.js`、`host/surface.js` 改动需宿主重启或 HMR 重载；`client.js` 走 client HMR。

## 未发布 — 自动重试与原生工具屏蔽的真正生效修复

- **自动重试从不生效的根因与修法**：`agent/request-error` 是瀑布事件，内置 `dsh-llm-retry` 先注册；`pdsh_retry` 的监听器注册在下游，内置一旦返回 `{kind:'retry'}` 就短路瀑布，我们的 `handle` 永远收不到失败（`pdsh_retry status` 的 debug 全 0 就是证据）。修法：`ctx.on('agent/request-error', ..., { prepend: true })`，抢占瀑布最上游，先 `await next()` 拿到内置决定——内置重试就透传（尊重它），内置放弃（返回 undefined / 抛错）才按自配置退避接管。Cordis 4.1.0 确认 `options.prepend` 合法（`unshift` 监听器）。
- **原生工具屏蔽的执行层漏放修法**：`tools.guard` 回调里有 `if (!root) return undefined`，而 `agentRoots` 由 `rememberAgent` 异步填充（0/250/1000ms 重试），会话刚建时 root 还没就位——这段窗口里所有被禁工具（read/glob/grep/todo/goal）被整体漏放。修法：删掉该早退，root 为空时传 `mode: undefined` 给 `guardDecision`（`modeToolAllowed` 对无模式返回 true，全放开），禁用清单检查与项目无关照常生效。
- **注入层探索结论（为何不 register 覆盖）**：宿主 0.2.2-rc.5 的 `tools.restrict({deny})` 明确 `does not affect scoped registrations`——`PDSH_REPLACED_HOST_TOOLS` 里 glob/grep/todo/goal 是 preset 在 agent/preset scope 无条件注册的，deny 调用抛错被 catch 吞掉，摘不掉；`read`/`edit` 已在 `cordis.patch.yml` 的 `tool-fs` 配置里 `read:false/edit:false` 关掉注册。`tool-fs-search`/`tool-goal`/`tool-todo` 无 per-tool 开关，preset 层关不掉。`agent.ctx.tools.register` 同名覆盖只能 shadow（工具名仍在注入面），与 guard 效果重叠且易碎，不做。最终方案 = guard 硬拦 + persona 提示改名。
- **测试**：`test/wiring.test.mjs` 新增两条——retry 监听必须 prepend、guard 在 root 未解析时仍拦禁用工具；`fakeHost` 记录 `listenerOpts`。全量 916 pass / 0 fail / 1 skip，accept 126/126。
- **生效条件**：`host/surface.js` 改动需宿主重启或 HMR 重载。

## 0.4.3

### 重复熔断两个误判修复：Markdown 表格分隔行不再误杀、恢复次数设置不再「自动回默认」

- **表格分隔行误判**：思维链里反复出现 `|---|` / `| --- | --- |` / `------` 这类 Markdown 表格分隔线时，`findRepetition` 把它们当「同一单元连续重复」而熔断（实测连烧 7 轮恢复预算）。根因：这些单元通篇是标点/符号，没有任何字母或数字，却被当成有信息量的复读单元。修法：`isTrivialUnit` 增加硬闸门——**不含任何 `Letter`/`Number` 的单元永不作复读单元**（含数字的 `2/2/`、含文字的 `结论|---|` 仍照常命中）。
- **恢复次数「自动回默认」三因**：
  1. **任务 worktree 读旧快照**：配置是项目级的，但任务 worktree 里的 `.pdsh/config.json` 是建分支时的快照，永不随设置页的修改更新。会话在 worktree 里运行时 `loadConfig` 读这份旧文件（没有新键 → 回落默认 3）。修法：`loadConfig` 与 `config.save` 都把 worktree（`.git` 是 `gitdir:` 文件）归一到主项目根；新增 `worktreeMainRoot()`。
  2. **设置页根漂移**：`/state` 不带 session 时解析到「最近会话的项目」，保存写进 A、重载读回 B，输入框就显示回默认。修法：设置页把首次解析到的 `status.root` 钉死（pinnedRoot），之后 load/save 都用同一个根。
  3. **跨会话配置串味**：`repeatGuard` 一个进程级 `cfg`，任何项目的 `/state` 轮询都会 `configureGuard()` 覆盖它。多会话/多项目并存时，A 的阈值被 B 的轮询改回默认。修法：阈值改为按会话存（`configureFor(sid)` / `cfgOf(sid)` / `limitOf(sid)`），surface 在 turn/end 与 stream 帧都按会话所属项目设值，全局 `configure()` 不再动已绑定的会话。
- **数字输入中途写盘**：设置页的数字框原先每敲一个键就 `saveConfig` + 整页 `load`，输入 `100` 会依次写 1、10、100，中途 `load()` 把受控值刷回旧值——这是「设置自己变回去」的又一个来源。改为 `numberInput`：本地草稿，失焦/回车才提交。
- **测试**：`test/repetition-guard.test.mjs` 新增表格分隔行 + 按会话阈值两例；`test/core.test.mjs` 新增 worktree 读主项目配置一例。全量 915 项（914 通过 / 1 跳过 / 0 失败），accept 126/126。
- **生效条件**：`host/core.js` / `host/repetition-guard.js` / `host/surface.js` 改动需宿主重启或 HMR 重载；`client.js` 走 client HMR（重开设置页）。

## 0.4.2

### 决策卡（pdsh_issue）：输入框上方可点选卡，点完即时送回模型

- **卡片位置**：`pdsh_issue` 的待拍板卡改注册在 `conversation.input.overlay`，浮在输入框卡片自身顶部（`top:0`，不再用 `bottom:100%` 压住消息流），鼠标点选即回答；消息流里的 `IssueCard` 降为只读摘要，两处不再重复。
- **回答闭环**：`issue.answer` 成功后自动排一条免确认 `issue-answer` 续推把答复送回模型；client 提交成功即 `notifyContinueChanged()` 唤醒投递器，同刻注入，不再等 3 秒轮询。
- **只弹新鲜卡**：`state.issues` 只投影最近 30 分钟内的 open issue，历史遗留问题不再反复弹；卡片带「稍后」按钮，按 session 记住忽略。
- **注入策略统一**：编排策略 / 反思续推 / 续推指令全部改指 `pdsh_issue`，去掉教模型用 `ask_user_question` 或会话里列 A/B/C 的文案；收尾明确「不要反问要不要蒸馏」。
- **测试**：`test/surface.test.mjs` 新增决策卡闭环测试；`test/client-boot.test.mjs` 锁定 `conversation.input.overlay` 注册；全量 912 项（911 通过 / 1 跳过 / 0 失败）。

### 重复熔断误判修复：单字符数字/标点不当复读单元

- `repeatOutputMinUnit` 默认 `1 → 2`；`findRepetition` 内部加硬闸门，纯单字符数字/标点（如构建号 `00-0000000000` 的尾段 `0`）永不作复读单元。有结构的短单元（如 `2/`）仍可命中。

### 移除 A+C 工作台主题代码

- 移除 `workbench*` 配置键、设置页主题分组与相关客户端组件/文档；保留 `pdsh_issue` 卡片修复。

### pdsh_run 子进程隔离 + 内存硬限：OOM 不再连坐 DSH 宿主

- **事故**：12-18 12:56 内核 OOM 杀掉 `lceda-pro`（pid 25605，899MB anon）。它跑在 `app-deepseek-harness-4298.scope` 里——是 08:59 另一个会话用 `pdsh_run` + `nohup` 起的嘉立创EDA，留在 DSH 的 cgroup 里。systemd 见该 scope 有进程被 OOM 杀，而该 scope `OOMPolicy=stop`（系统默认 `DefaultOOMPolicy=stop`）→ **停掉整个 DSH scope**，用户看到「DeepSeek Harness 已被 Linux 内核终止」。子进程被 OOM 杀 → 连坐宿主。
- **修法（隔离 + 硬限）**：`pdsh_run` 的子进程默认改走 `systemd-run --user --scope -p MemoryMax=4096M -p MemorySwapMax=0 --quiet -- <cmd>`。独立 `run-*.scope` 让 OOM 只影响该子进程；`MemoryMax` 把它的内存封顶，超限由内核在该 scope 内动手（实测 `python3` 分配 80×16MB 在 512MB 上限下被 SIGKILL，宿主与系统内存毫发无伤）。
- **fail-open**：非 Linux / 无 `XDG_RUNTIME_DIR` / 无 `DBUS_SESSION_BUS_ADDRESS` / `systemd-run` 探测失败（一次进程内缓存）→ 照旧直接 spawn，功能不受影响。
- **关键坑（必须转义 `$`）**：`systemd-run` 会把 argv 里的 `$VAR` / `${...}` 当环境变量展开（`$$` 是它的字面 `$` 转义）。不转义时 `wrapBash` 的 `${!__pdshA[@]}` 被展开成空串——stderr 出现 `Invalid environment variable name...`，持久 shell 的环境变量回传直接断掉（2 个 persist 测试红）。`isolationArgs` 现在把每个参数里的 `$` 转义成 `$$`；实测 `$X`、`${X}world`、`$?`、`${!A[@]}` 全部恢复正常。
- **ENOENT 归一**：`systemd-run` 找不到可执行文件时不抛 ENOENT，而是 exit 1 + `Failed to find executable X: No such file or directory`。`runProgram` 把它归一成 `error` 含 ENOENT，解释器回退链（`pwsh`→`powershell`、`python`→`py`）才不会断。
- **SIGKILL 留痕**：被内核 OOM 杀掉时 node 给 `code=null` + `signal=SIGKILL`；`formatExec` 新增一行说明「可能是触及隔离 scope 的内存硬限（MemoryMax），或外部 kill」，不静默当作普通退出。
- **配置**（`DEFAULT_CONFIG`，走 `config.save` 自动白名单）：`execIsolate`（默认 `true`）、`execMemoryMaxMb`（默认 `4096`）、`execMemorySwapMaxMb`（默认 `0`），在 `configureGuard` 里接给 `configureExec`。
- **测试**：新增 `test/exec-isolation.test.mjs`（13 例：候选判定、参数拼装、`$` 转义、配置边界、隔离下 stdout/stderr/退出码/cwd/env/超时杀进程组、持久 shell 状态回传、SIGKILL 提示）。全量 898 项（897 通过 / 1 跳过 / 0 失败），accept 132/132。
- **生效条件**：`host/exec.js` / `host/core.js` / `host/surface.js` 改动需宿主重启或 HMR 重载。

### A+C 工作台：会话级换肤（无浮层，默认关闭）

- **是什么**：把之前 `sample_interfaces/` 里的 A+C 配色做进 powerdsh 插件，但**只保留换肤、去掉全部浮层 UI**。早期版本把一套浮层控件（左上会话指示、悬浮侧栏卡片、右上工具条、底部控制条、流光）盖在 DSH 原生界面上，两套 UI 叠加、互相遮挡，已整体删除。现在工作台**不渲染任何界面**，只负责配色。
- **会话级生效（关键修正）**：换肤组件挂在**会话作用域**的 `conversation.composer.dock` 上——每个对话单独挂载，挂载时覆盖主题、切换/关闭对话时自动 dispose，主题**不会泄漏到其他对话**。这是「主题只对本次对话生效」的实现：作用域即会话，而不是写死一个全局层。
- **换肤走 DSH 官方 theme service**：`ctx.theme.overrideTokens('powerdsh', { token: { light, dark } })` 覆盖 `--dsw-alias-*` / `--dsw-specific-*`，由 layout 的 ThemePresenter 内联应用到 `body.style`。手写 `<style>` 里的 `!important` 赢不过内联样式，所以必须走这个 API；dispose 即恢复原生主题。明暗切换调用官方 `ctx.theme.setTheme`，与 DSH 外观设置同一处持久化。
- **配置键读取修正**：组件从 `/pdsh/api?action=state` 读 `status.config`（完整项目配置，含 `workbenchEnabled/workbenchPalette`）；此前误读顶层 `config`（那是搜索配置投影，无工作台键），导致开关永远读不到、界面不生效。
- **默认关闭，设置页「主题」分组控制**：`DEFAULT_CONFIG` 的 `workbenchEnabled`（默认 `false`）与 `workbenchPalette/workbenchMode/workbenchScale/workbenchHeatmap/workbenchFlow/workbenchFolded`。设置页「主题（A+C 工作台）」分组提供开关、4 套配色、明暗、尺寸、热力图、流光控制；关闭时组件返回 `null`，DSH 原生界面完全不变。
- **数据面保留**：host 的 `/pdsh/api?action=workbench.data`（journal 轮次统计的 84 天热力图与会话列表，非写死）与相关纯函数（`pdshHeatLevel/Stats/Months`）保留并单测，供后续独立界面复用；当前无浮层 UI 消费它。
- **locale**：zh/en 内联字典与 `locale/*.json` 同步新增 `workbench.*` 与 `settings.groupTheme` 键（locale 一致性测试强制两边相等）。
- **测试**：`test/client-boot.test.mjs`（工作台挂在会话作用域 composer.dock、热力图等级/统计/月份分组、配色投影回落、主题 overrideTokens 映射）；`test/surface.test.mjs`（workbench.data 空集与真实 journal 聚合）。全量 884 pass / 0 fail / 1 skip，accept 129/129。
- **生效条件**：`client.js` 改动走 client HMR；`host/surface.js`/`host/core.js` 改动需宿主重启或 HMR 重载。设置项与换肤都在 client 侧，宿主重启后重开设置页即可。

### 工具注入层去重：pdsh 已替代的 DSH 工具不进 systemPrompt

- **为什么需要**：`web_search`/`web_fetch` 原先只有「调用时拒绝 + preset 不挂」两层，模型仍可能在其他 preset 下看到它们的 schema。用户要求：**注入大模型时只注入 pdsh 工具，不注入已被 pdsh 替代的 DSH 原生工具**。
- **注入层正解是 `tools.restrict()`**：宿主的 `ctx.tools.restrict({ allow/deny })` 作用在** agent 作用域**（`agent.ctx`），让被禁工具的 schema 直接从 `systemPrompt` 的注入描述里消失——不是调用时才拒。工具服务明确禁止 context-global 的 restrict（会遮掉所有 agent），所以必须挂在 `agent/created` 里用 `agent.ctx.effect(...)` 绑定该 agent 生命周期。
- **用 `deny` 而非 `allow` 白名单**：`restrict` 的 `allow`/`deny` 名字必须是「全局/祖先已注册」的工具名，`allow` 写漏/版本变动即抛错；`deny` 对未知名字不抛错，新增 pdsh 工具不会误伤，切 preset 带回工具也无妨。单一清单 `PDSH_REPLACED_HOST_TOOLS`（当前 `web_search`/`web_fetch`）同时驱动**注入层 restrict**与**执行层 `guardDecision`**，两道闸不再各写一份。
- **范围只列完全等价替代**：`web_search`/`web_fetch` → `pdsh_search`/`pdsh_fetch`。`read`/`write`/`glob`/`grep`/`todo`/`subagent`/`ask_user_question`/`skill`/`present` 等**无 pdsh 等价物**，不进此列（砍掉会废掉编排、提问、技能加载与交付链路）。
- **测试**：`test/wiring.test.mjs` 给 fakeHost 的 `agent.ctx` 补 `tools.restrict` 记录，新增断言「`agent/created` 触发一次 agent 作用域 restrict、deny 为 `web_search`/`web_fetch`、用 deny 而非 allow」。全量 877 pass / 0 fail。
- **生效条件**：`host/surface.js` 改动在宿主 HMR 根内或需重启宿主；新会话生效（已开会话的注入段是旧的，需重开或重启）。

### 重复熔断：恢复次数可自定义，恢复后计数重置

- **用户要求**：「重复熔断需要可以自定义的次数，而且熔断恢复后（模型可以正常输出）熔断次数需要重置」。
- **恢复次数可自定义**：原先硬编码在 `host/surface.js` 的 `const maxRecovery = 3` 抽成配置项 `repeatRecoveryMaxRounds`（默认 `3`，`0` = 熔断后不再恢复），落在 `DEFAULT_CONFIG`（`host/core.js`）与 `DEFAULT_REPEAT_GUARD_CONFIG`（`host/repetition-guard.js`），走 `config.save` 白名单；设置页「重复熔断」分组新增输入框「熔断后最多恢复几轮（0 = 不再恢复）」，中英 `locale/*.json` 与内联字典同步。
- **恢复判据抽成纯函数 `repeatRecoveryDecision()`**：判定「模型恢复正常输出」不再只看 `payload.reason.kind === 'completed'`，而是看**这一轮真的有实际文字输出、且没有被取消/出错**（`aborted` / `cancelled` / `error` 都不算恢复）。这样熔断后的恢复轮次只要正常输出，计数立刻归零；反之一次偶发复读不会烧掉后续所有预算。
- **计数语义**：熔断轮累加到上限就停（记一次 `exhausted` 并清零）；正常输出轮归零。诊断 `/pdsh/api?action=state` 的 `repeat` 投影新增 `recoveryMax`（当前上限）与 `recoveryUsed`（各会话已用次数），`repeatGuard.snapshot()` 暴露 `recoveryMaxRounds`。
- **测试**：`test/repetition-guard.test.mjs` 新增 4 例（自定义上限累加/用尽、默认 3、正常输出归零、出错/空输出不重置）；`test/wiring.test.mjs` 新增 2 例（真实 turn/end 链路上自定义 2 轮且重置后再熔断从 1 起算；自定义 1 轮用尽记 `exhausted`）。全量测试通过。

### 重复输出 / 重复思考熔断（新增 `host/repetition-guard.js`）

- **为什么需要**：`pdsh_run` 的跳出护栏只拦**工具调用**（同一命令反复重发）。但模型还有另一种卡死形态——**在一次生成内部复读**：答着答着把同一段话重复 N 遍，或思维链绕进同一段推演出不来。这期间工具还没被调用，任何工具层护栏都拦不住。上一条记忆节点记的现象（思维链里出现 `mash`/`msh` 这类编造的假工具名，随后是 `2/2/2`、`1,1,1` 式符号复读）就是这一类。
- **判据（确定性、零模型调用、零网络）**：盯宿主的 `agent/assistant-stream` 增量，只看**尾部**——尾部是同一个单元连续重复才算命中。输出单元 ≥1 字符、连续 ≥4 次；思考单元 ≥6 字符、连续 ≥5 次（阈值更宽：思维链里反复引用同一结论是合理的，误杀代价更大）。原文不成块时再走一次「去空白」的兜底（`2/2/\n2/2/…` 这种被换行切开的复读靠这条路命中）。只看尾部是为了不误伤正文中间的合理重复。
- **熔断动作**：`agent.cancel({kind:'hook', reason:'powerdsh:repeat-output|thinking'}, {keepInbox:true})` 中止这一轮生成。持久日志不动（可追溯），只是不再为复读的垃圾继续计费；`keepInbox` 保证用户在此期间的输入不丢。
- **熔断之后不是沉默**：排一条恢复指令——禁止复述上一轮任何句子，直接把已想清楚的部分作为结论输出，思维链要短、绕圈就立刻停笔。同一条会话最多恢复 3 次，用完就停（不让熔断本身变成新的循环）。这一轮**不蒸馏**（复读的垃圾不该进记忆），也**不叠**普通/反思续推（两条指令同时到只会更乱）。
- **思维链防塌（第二层）**：`host/thinking.js` 新增「思维链防塌」段——工具不可用时直接说「缺 X」，不要猜工具名硬编一次调用再解释它失败；思维链有硬性长度上限，推演超过十来句还没落地就停下收敛成结论；发现自己正在重复同一句就立刻停笔交结论。
- **为什么不是新工具**：熔断必须发生在**生成过程中**，而模型没法调用一个工具去监控自己正在生成的内容。宿主也没有「限制输出长度 / 限制思考长度」的运行时开关（`agent/request` 已标 deprecated，`AgentOptions.maxTokens` 只在创建时生效）。所以只能挂在 `agent/assistant-stream` 事件上——**工具数不变（36）**。
- **配置**（项目 `.pdsh/config.json`，走 `config.save` 白名单）：`repeatGuard` / `repeatOutputMinRepeats` / `repeatOutputMinUnit` / `repeatOutputPeriodMax` / `repeatThinkingMinRepeats` / `repeatThinkingMinUnit` / `repeatThinkingPeriodMax` / `repeatWindowChars` / `repeatThinkingMaxChars`（默认 0 = 关，不按长度熔断）。
- **诊断**：`/pdsh/api?action=state` 新增 `repeat` 投影（命中次数、输出/思考分列、最近一次命中的单元与次数、当前阈值、诊断一行）。README（中英）新增「重复输出 / 重复思考熔断」一节与配置表条目。
- **测试**：`test/repetition-guard.test.mjs`（17 例：尾部判据、去空白兜底、重复次数回溯、通道阈值差异、开关关闭、会话隔离、缓冲生命周期、长度上限、恢复指令文案、诊断行）；`test/wiring.test.mjs` 新增 3 例（复读真的 cancel、正常输出不误杀、熔断轮排恢复指令且不叠续推）。全量 875 pass / 0 fail，accept 122/122。

### 工具整合：pdsh_git / pdsh_file / pdsh_search

- **`pdsh_git`（新，替换 `pdsh_push`）**：把推送能力并入统一 git 工具，新增 action `status`（ahead/behind）、`push`（1×/2× 退避重试）、`install-guard`（pre-push 钩子拦记忆分支外推）、`pull`（`--ff-only`，记忆分支拒拉）、`fetch --all`、`log`、`branch`、`diff`、`commit`。记忆分支只在本机的约定贯穿 push/pull；`host/git-tools.js` 注入 runner、纯逻辑可单测。同步改 `pdsh_doctor` 提示为 `pdsh_git`。
- **`pdsh_file`（新，合并 `pdsh_read` + `pdsh_edit`）**：`action=read` 读 UTF-8 行段、`action=edit` 唯一命中的字面量替换，路径限项目根内。工具数不变（两旧工具→一新工具）。
- **`pdsh_search`（新，外部搜索）**：`scope=github`（repos/issues/users 免 key，code 需 `GITHUB_TOKEN`/`config.githubToken`；限流 10/30 次每分钟）、`web`（高级语法 `site:`/`filetype:`/`"短语"`/`-排除` 原样透传；默认 360+Bing 免 key 兜底，配 `braveSearchKey` 走 Brave API）、`academic`（`crossref` 默认免 key、`openalex`（2026 起按美元计费，需 key 提额）、`arxiv`（免 key，Atom→JSON）、`semanticscholar`（无 key 会 429））。key 只从 config/环境变量读、不硬编码；外部结果标注不可信、只抽精简字段。`host/search-tools.js` 注入 fetch，全单测不真联网。
- **`pdsh_research` 并入 `pdsh_search`（求解模式）**：`pdsh_search` 新增 `mode` 参数——`mode=search`（默认，外部搜索）+ `mode=solve`（原 `pdsh_research` 的 L3 求解：给 `goal`/`error`，拼症状/方案/反例查询，回证据+本仓库约束+可落盘研究稿，`save=true` 存 `.pdsh/research/`）。删除 `pdsh_research` 工具注册，工具数 **37 → 36**。schema 用 `required: []` + execute 内按 mode 校验；`research=false` 开关只挡 solve 模式。系统提示、预设、guard 提示、README（中英）、FEATURES 里的 `pdsh_research` 引用同步改为 `pdsh_search {mode:"solve"}`。
- 工具数由 37 调整为 **36**；wiring/accept/README（中英）同步。全量 855 pass / 0 fail，accept 119/119。
- **pdsh_search 配置与 key 落盘**：非敏感项（`searchEnabled/searchWebEngine/searchAcademicProvider/searchGithubType/searchTimeoutMs/searchLimit`）进项目 `DEFAULT_CONFIG`，走 `config.save` 白名单；4 个 API key 存独立全局文件 `~/.dsh/powerdsh/search.json`（不进 git/备份、不回显明文，掩码显示）。优先级：`config > 环境变量 > 全局 key 文件`。设置页「网络搜索」折叠块：select/toggle/input + 每个 key 的保存按钮，回显掩码，`state.search` 投影带 `config/keys/envSet/keysSource`。编码提示里的工具名同步为 `pdsh_file`（原 `pdsh_read`/`pdsh_edit` 已并入）。

## 未发布（task-005：computer use 大工程）

### 操作优先级：脚本 > 静默 > 抢占，抢占必须请示（含 Windows 降级）

- **三档闸门**：`pdsh_desktop` 的操作按用户定调分三级——`invoke`/AT-SPI 与只读 `cursor` 是脚本（`confirm:true` 即可，不占用户鼠标键盘），截图/OCR 是静默（不碰前台），`click/key/type/scroll/drag/pointer/activate/close/minimize` 与含坐标步的 `steps` 是抢占型（会抢前台/接管输入，Wayland 下无法后台化）。抢占型除 `confirm:true` 还须 `userApproved:true`——先请示用户拿到同意才带，未带返回 `needsUserApproval`，绝不偷偷抢。
- **浏览器同口径**：`pdsh_run.browser` 的 `action=activate` 也按抢占处理，缺 `browser.userApproved:true` 直接拒绝，不碰 CDP `/json/activate/`。
- **提示与测试**：`DESKTOP_RULES`、完整注入段、短能力段统一三档口径；`approvalTier()` 纯函数钉死分级，`test/linux-desktop.test.mjs` + `test/browser.test.mjs` 覆盖闸门（全量 841）。
- **Windows 降级适配**：桌面驱动（`pdsh_desktop`/`pdsh_vision`）仅 Linux，非 linux 入口 early-return `unsupported`（不 spawn 驱动）；`DESKTOP_RULES` 与 `DESKTOP_UNSUPPORTED_ERROR` 措辞平台中性，README 写明 Windows 改用 `pdsh_run`（pwsh/CLI）与 CDP 文本。`test/windows.test.mjs` 补断言：win32 下抢占闸门三态不泄露、规则不含 KDE 专属措辞（Windows 无实机，仅 win32 形状单测覆盖）。

### burst 动作流：一次调用 20 步，中间零截图零往返

- **`pdsh_desktop {action:"steps", steps:[...]}`（新，写闸门 confirm:true）**：按声明顺序执行最多 20 步——脚本优先 `{op:"invoke",app,role?,name?,actionName?}`（AT-SPI，不占物理输入）与坐标兜底 `{op:"click"|"key"|"type"|"scroll"|"drag"}` 混排；**任一步失败即中止整个序列**并报 `failedAt`（后续步骤依赖前面的状态，盲跑只会踩得更深）；末尾一次窗口列表回读做文本校验（不截图）。10 步任务从 ~20 次往返压成 1 次。
- **驱动侧编排重写**：`linux-desktop-input.py` 的 steps 按声明顺序执行（之前 atspi 先于坐标跑，顺序错会踩状态）；EIS 连接懒开（首条坐标步才建），atspi 步不发输入；失败即停，不再「atspi 失败还继续跑剩下的 EIS 步」。
- **真机验证**：3 步混排序列第 2 步（invoke 不存在动作）失败即中止，`failedAt=1`，第 3 步（ctrl+s 保存键）确实没有执行。
- **测试**：steps 序列透传（fake driver，count/ops 钉死）；全量 804。
- **computer use 大工程（task-005）四个切片至此全部落地**：0 截图止损 → 1 pdsh_vision 视觉分离 → 2 脚本优先 invoke → 3 事件驱动 wait + 三态 → 4 burst 动作流。往返次数：10 步任务 ~20 次 → 规划 1 + steps 1 + 校验 0-2 ≈ **2-4 次**；物理输入只在真坐标兜底时发生。

### 事件驱动 + 三态报告：等条件一次到位，不再轮询截图

- **`pdsh_desktop {action:"wait"}`（新，读操作）**：等条件满足才回来——`{app|title, timeoutMs}` 等窗口出现（主路径：KWin windowList 轮询，实测命中 waitedMs≈33–42ms），`{event, app?, timeoutMs}` 等 AT-SPI 事件（备选：要求桌面开了辅助事件广播）。一次等待代替 N 次轮询截图；超时返回 `timedOut:true` + 「不要对同一条件再等一次」。
- **三态报告（统一约定）**：桌面/视觉工具返回带 `status`——`done`（做完）/ `blocked`（被拦，换路径别原地重试）/ `needDecision`（必须停下问人）。截图预检与 missGuard 的两个升级档现在都有显式 status；注入提示加了三态语义与 wait 用法。
- **平台事实（实测）**：这台 KDE Wayland 的 AT-SPI 事件总线在默认配置下是空的——`EventListener.register_full` 全部成功但 10 秒零事件（切窗口也不发），窗口激活由合成器管理、工具包不发 `window:activate`。所以 `waitEvent` 是「环境配好（`QT_ACCESSIBILITY=1` 等）才可用」的备选，probe 新增 `atspi_events` 能力项如实报告；`waitWindow` 不依赖事件广播，是可靠主路径。
- **测试**：wait 参数透传（假驱动）+ blocked/needDecision 两档语义钉死；`test/linux-desktop.test.mjs` 15→17 用例，全量 803。

### 脚本优先：invoke 直接触发控件动作，不占用户的鼠标键盘

- **真机验证（KDE Wayland）**：AT-SPI doAction 完全可用——`win.toggle-command-palette` 两次 invoke 均 `ok:true result:true`，动作作为事件发给应用，**物理指针/键盘零占用**。这是「不打断用户」的落地，也是 Skydive「砍回路往返」的插件级等价物。
- **`pdsh_desktop {action:"invoke"}`（新）**：`linuxAtspiAction({app, role?, name?, actionName?}, {confirm:true})` → 输入驱动新增 `atspi` op（`host/linux-desktop-input.py`）：按应用名子串找 AT-SPI 顶层应用，遍历控件树（深度 10），role/name 子串匹配 + 动作名精确匹配，跨候选节点找第一个**真的带目标动作**的（富动作常在更深的 webContents frame 上，外壳 frame 只有 doDefault，不能因排前就判死）；动作不存在时回报该节点可用动作列表。走 confirm:true 写闸门（改变应用状态），错误信息说明与 EIS 的区别。
- **a11y 输出带 `actions`**：`host/linux-desktop.py` 每个节点新增 `actions` 字段（可调用动作名，最多 6 个）——模型看一眼就知道哪些控件能脚本调用，不用截图试错。
- **steps 混排**：输入驱动的 `steps` 编排允许 atspi（脚本优先）与 EIS 输入（坐标兜底）混合，atspi 失败即中断。
- **便宜阶梯改序**：`cheapLadder` 第一步从 uia 改为 `script`（invoke/动作序列/CLI，零图像零往返）——动作发给应用不占物理输入，一次往返做完一串，这是数量级的省。DESKTOP_RULES 与注入提示同步加「脚本优先」条。
- **测试**：`linuxAtspiAction` 无 confirm 拒绝（不 spawn 驱动）+ op/查找参数原样透传（假驱动）；`cheapLadder` 阶梯顺序钉死 script 第一。

### pdsh_vision：视觉从 computer use 中分离（第 36 个工具）

- **背景**：`pdsh_desktop` 把「截图 + a11y 读 + 点击 + 记账」混在一件工具里，是「截一张图 → 思考 → 下一步」回合制的物理根源。视觉拆出去之后，图像成本单独记账，动作（脚本）不占图像预算。
- **三工具分工**：`pdsh_vision` 只管**看**（shot/crop/diff/ocr/status），`pdsh_desktop` 只管**动**（probe/windows/a11y/输入，screenshot 已移除），`pdsh_computer` 只管**预算**（台账/阶梯/超预算问人）。
- **铁律：图片默认不进上下文**。模型拿到的是路径 + token 估算 + 本地预处理后的最小信息（OCR 文字 / 变化区域 / 裁剪后路径），要真看图才 `read_image`。
- **本地预处理（省 token 的关键）**：
  - `crop`：从已有截图裁目标区域，可降采样，按裁剪后面积计费（400×300 裁块 ≈ 160 tok，全屏 2765 tok）。
  - `diff`：比两张图，只回变化像素占比 + 变化区域外接框——结论是文字，不是图；没变化直接回「不要补截图」。
  - `ocr`：对截图或区域跑 tesseract（`host/vision.py`），只回文字。
- **桌面预检随截图迁移**：`pdsh_desktop {action:"screenshot"}` 移除，`pdsh_vision {action:"shot", id/title/className}` 承接定向截图与桌面预检（目标不在当前虚拟桌面就拦下报两个桌面号；同一目标连 2 次截不到 `needDecision` 停下等人）。
- **记账**：台账同一本 `.pdsh/computer.json`，kind 增加 `vision-shot`（计张数与 token）/ `vision-crop` / `vision-diff` / `vision-ocr`（文本读取，不花图像钱）；`desktopSummary` 的 textOps 计入 `vision-ocr`。
- **新增文件**：`host/vision.js`（纯函数 visionPlan/cropBox/visionTokens + runVisionOp 包装）与 `host/vision.py`（一次性预处理驱动：crop/diff/ocr，tesseract 缺失时 ocr 返回 ok:false 不影响其余）。
- **测试**：新增 `test/vision.test.mjs` 12 个用例——纯函数（阶梯顺序钉死「文本 → diff → ocr → 裁剪 → 才 read_image」、cropBox 越界夹回/降采样计费/非法参数 null）+ 真驱动（PIL+tesseract 可用才跑：crop 落盘、diff 相同图 changed=false/不同图带外接框、尺寸不一致 ok:false、OCR 读出画上去的文字、未知 op 与坏 JSON 不抛）；`test/wiring.test.mjs` 工具数 35→36。

### 截图止损：目标不在当前虚拟桌面就拦下，连 2 次截不到就停

- **回归**：用户切到别的虚拟桌面后，全屏截图里没有目标窗口，模型判定「没看清」再截一次——盲截循环，每轮都起 spectacle + 占 desktopGate 槽位 + 一次模型往返，反复打断用户；最后自动截不到，轮到用户手动截图。
- **根因**：`windows` 列表不带桌面信息，`screenshot` 全屏只截**当前虚拟桌面**，两者对不上；「截不到」没有任何停止机制，「同一画面不重截」只是写进 DESKTOP_RULES 的软规则。
- **修复（三层）**：
  1. `linux-desktop.py` 的 `WINDOW_SCRIPT`/`ACTIVE_SCRIPT` 给每个窗口加 `desktop` 虚拟桌面编号（0 = 所有桌面可见），`windows` 返回透传——模型看一眼就知道目标在不在当前桌面，不用截图试错。
  2. `host/linux-desktop.js` 新增纯函数 `desktopPrecheck(windows, target)`：目标在别的桌面 → `blocked:true`，错误里带两个桌面号并明说「全屏截图只截当前桌面，不要重截」；`desktop` 未知或 0（所有桌面可见）放行，不因数据缺失拦任务；目标不存在报 `no-target`（窗口关了/名字错了）。
  3. `pdsh_desktop` 的 `screenshot` 支持带 `id`/`title`/`className` 定向截图并触发预检；同一目标**连 2 次**预检不过 → `needDecision:true` 停下等人（给「activate 该窗口」或「用户切回去」两条路），不给第三次盲截的机会；成功截图即清零计数（进程内存态，宿主重启归零是正确行为）。
- `test/linux-desktop.test.mjs` 新增 8 个用例：同桌面放行、异桌面 blocked、desktop 0 放行、null 放行、no-target、无活动窗口放行、miss 计数连 2 停 + 清零、limit=1 边界。

## v0.4.1 — 2026-12-16（安全护栏修补版）

### 新增 pdsh_run 代码策略：执行前静态拒绝灾难级命令

#### 新增

- **`host/exec-policy.js`**：`pdsh_run` 入口的静态扫描（离线、零模型调用）。分两档——`block` 直接拒执行并给出替代写法，`warn` 放行但在结果里明写代价。9 条规则：删根/删家/删通配全量（`rm -rf /`、`rm -rf ~`、`rm -rf "$DIR"`，变量为空即删根）、写块设备与格式化（`mkfs`、`dd of=/dev/sd*`、`wipefs -a`）、fork bomb（引号内的字面量不算）、递归改根权限、**递归 glob 一次性物化全量路径**（`glob.glob(..., recursive=True)`、`list(rglob(...))`）、无边界 `find /`、破坏性 git（`reset --hard`/`clean -fdx`/`push --force`）、无 WHERE 的 `DELETE`/`UPDATE` 与 `DROP`/`TRUNCATE`、`curl | bash`。
- 判据是「不可逆且几乎必然是错的」，不是「看起来危险」：`rm -rf ./dist`、`rm -rf node_modules`、`npm test | tail -30` 一律放行。一条误拦就会让模型改用更绕、更难审计的方式干活。
- `test/exec-policy.test.mjs` 17 个用例覆盖两档判定、误拦边界与提示文案。

##### 补齐「不破坏用户环境」类 HARD 规则

护栏目标收窄为一句话：**只保证不破坏用户环境**。新增 5 条 block 规则（均只针对不可逆、几乎无正当用途的写法）：

- `shutdown-reboot`：`shutdown`/`reboot`/`halt`/`poweroff`/`systemctl poweroff|reboot|suspend`/`init 0|6`（日志里出现 `reboot` 字样不算，按命令首词判定）。
- `kill-user-processes`：杀 PID 1、`pkill`/`killall` 按名字批量杀 `node`/`python`/`bash`/`dsh`/`deepseek`/`chrome`/`msedge`/`plasmashell`。精确 `kill -9 <自己起的 pid>` 放行。
- `system-config`：写 `>> /etc/*`、`sed -i .../etc/*`、`sysctl -w`、`systemctl enable|disable|mask`、`crontab -`。只读 `/etc` 放行。
- `system-package`：`apt|apt-get|yum|dnf|zypper install|remove|upgrade...`、`pacman -S|-R|-Syu`。项目内 `npm`/`pip`/`pnpm` 放行。
- `python-unsafe-exec`：一次性申请超大连续内存（`[0]*10**9`、`bytearray(20 亿)`）、`os.system` 拼破坏性命令；流式遍历放行。

判据始终是「不可逆且几乎必然是错的」：`git reset --hard`、`rm -rf ./dist` 等开发操作照常放行（只警告），不为「看起来危险」误拦。22 条正常命令实测零误拦。

#### 设计结论（重要）

**内存失控不该用运行期轮询来防。** 曾实现 `host/mem-watch.js`（每 500ms 扫 `/proc` 累计进程树 RSS，超阈值 `killTree`），已移除，原因有二：轮询只能事后发现，快分配器能在 500ms 采样间隔内吃掉数 GB，伤害在窗口内已经造成；且该模块的块注释里直接写了通配符路径，其中的 `*/` 组合提前闭合注释，造成模块级语法错误，DSH 宿主 import 时崩溃、插件整体加载失败、`pdsh_*` 工具全部消失。

真正的防线是**执行前静态识别**：`glob.glob(..., recursive=True)` 这条规则能直接挡住那次 6.9G 事故的第一行代码，而轮询挡不住。今后加护栏优先往 `exec-policy.js` 加规则，不要再引入运行期采样式兜底。

### 新增 pdsh_recall：会话消息撤回

#### 新增

- **`pdsh_recall {action, ids?, indices?, root?}`**：会话消息撤回，`list`/`recall`/`restore`/`clear`。撤回清单按 session id 存全局 `~/.dsh/powerdsh/recall.json`（不进项目 git，不碰 session.jsonl）。`agent/pre-step` 钩子里缓存最近消息快照并把已撤回 id 从 `decision.messages` 过滤掉——**模型下一轮真正看不到这些消息**，日志原样保留可追溯；撤回状态读失败 fail-open，不阻断会话。工具数 34 → 35。触发：用户或模型都能调。典型场景：贴错了大段日志/内容，撤掉后不再污染后续上下文。
- `test/recall.test.mjs` 覆盖状态读写、序号解析、消息过滤、CRLF/边界；wiring 断言同步 35。

### 浏览器探测支持 Linux/macOS

#### 修复

- `host/browser.js` 的 `BROWSER_CANDIDATES` 原来只有 4 条 Windows 路径，Linux 上 `pdsh_run {browser:{action:'launch'}}` 必然报「没找到 Chrome/Edge」。现补齐 Linux（`/usr/bin/microsoft-edge`、`google-chrome`、`chromium`、`/opt/...`）、macOS（`/Applications/...`）路径，并在候选都不中时沿 PATH 兜底（`microsoft-edge`/`google-chrome`/`chromium` 等）。本机实测探测到 `/usr/bin/microsoft-edge`，`launch` 起独立工位 CDP 成功。

### 新增 pdsh_edit，减少对 dsh-tool-fs 的依赖

#### 新增

- **`pdsh_edit {file_path, old_string, new_string, replace_all?, root?}`**：自包含的字面量编辑工具，只用 `node:fs`（`host/edit.js`），不碰 DSH 的 `ctx.fs` 或 fs 观察策略。语义：唯一命中校验（多处命中须 `replace_all=true`）、CRLF 按 `\n` 归一、路径钉在项目根内（拒绝对路径与 `..`）、2MB 字节上限、临时文件 + rename 原子写。`pdsh` 预设里把 DSH `tool-fs` 的 `edit` 关掉（`edit: false`），编辑改走本工具——工具数 33 → 34。保留 DSH 的 `read`/`read_image`/`write`/`glob`/`grep`，只去依赖编辑这一环。
- `test/edit.test.mjs` 8 例钉住行为；wiring 断言同步 34。

### 彻底禁用 DSH 自带的 web_search/web_fetch，联网统一走 pdsh

#### 变更

- **根因**：DSH 自带的 `web_search` 走 DeepSeek base URL（`/v1/tools/search`），账户欠费时整个模型请求返回 `HTTP 402 Insufficient Balance`，搜索能力直接挂掉；`web_fetch` 同理派生到同一 provider。这类调用还绕开 pdsh 的求解缓存/降级链路。
- **两层硬禁**：
  1. `pdsh` 预设的 `cordis.patch.yml` 不再挂载 `tool-web`（模型连工具 schema 都看不到，提示词指引也不注入）；
  2. `host/surface.js` 的全局 `guardDecision` 增加 `DISABLED_HOST_TOOLS` 集合（`web_search`/`web_fetch`），任何模式、任何预设都拒绝执行，防止 standard 等其他预设把它们带回来。
- **替代路径**：网页搜索 `pdsh_research`（插件自带原生 HTTP，360 主路 + Bing RSS 兜底，不碰 `ctx.web`）、抓页面 `pdsh_fetch`、浏览器操作 `pdsh_run {browser:{...}}`（CDP 直通，无独立 `pdsh_browser` 工具）。反思续推提示词里的 `web_search` 一并改为 `pdsh_research`/`pdsh_fetch`。
- `README.md` 工具表顶部加禁用说明；`test/surface.test.mjs` 新增断言覆盖「任何模式下 web_search/web_fetch 都被拒且指向 pdsh_research」。

## v0.4.0 — 2026-12-15（npm 首发）

以下此前标记「未发布」的内容随 0.4.0 一并发布到 npm registry（`npm i powerdsh`）。

### pdsh_run 超时上限收紧

#### 变更

- **`pdsh_run` 的超时上限从 10 分钟收紧到 2 分钟**（`MAX_TIMEOUT` 600000 → 120000）：超时参数只能往下调（最短 500ms），传更大的值按 120000 执行并在结果里标注。要跑更久的活得自己丢后台或重定向到文件，不再允许一次工具调用静默挂住对话。注入提示与工具描述同步改为「500–120000」。

### 热刷新写到正确位置

#### 修复

- **`pdsh_hot_reload` 写错了地方，打开了也不生效**：它一直把目录写进 profile `package.json` 的 `dsh.hmr.root`，而本机 DSH（0.2.2-rc.5）**没有任何代码读那个键**——HMR 只认 `cordis.patch.yml` 里 `hmr` 条目的 `config.root`（base 组合包默认 `root: []`，源码监听是关的）。于是每次改完 `host/` 都表现成「必须重启」，包括刚收紧的 `pdsh_run` 超时上限。现在 `setHmr` 写 patch 里的 `hmr` 条目（同时把 `disabled` 改回 `false`——写了 root 但条目被禁用等于没开），并在 enable 时清掉 `package.json` 里那个不生效的旧键；`hmrStatus` 的 `legacyRoots` 会把这种「看着开了其实没开」的状态如实报出来。新增 8 条测试覆盖内联/块数组写法、`disabled: true`、幂等、追加不破坏其它条目。

### 防止 DSH 把系统拖到假死/卡顿

#### 新增

- **系统负载护栏**（`host/guard.js`，默认开）：采样 `/proc/loadavg` + `MemAvailable` + PSI（3 秒 TTL），判 `none/soft/hard`。忙时暂停自动续推、`pdsh_run` 并发降到 1、桌面操作串行；过载时新命令与截图直接拒绝并回报当前负载。读不到指标一律放行（fail-open），非 Linux 退化为 `os.loadavg()`。注入段只在忙/过载时说一句，空闲零 token。配置 `systemGuard` / `systemGuardLoadPerCpu`(1.5) / `systemGuardMemFreeRatio`(0.12) / `systemGuardPsiAvg10`(40) / `systemGuardMaxExec`(2) / `systemGuardMaxDesktop`(1)；面板「设置 → 系统负载保护」可开关、调阈值、看当前负载与在跑的槽位。
- 测试 `test/guard.test.mjs` 9 例（解析、三档判定、fail-open、关掉、槽位限额与快照、投影行）。

#### 修复

- **`pdsh_run` 超时后可能永久挂住**：老写法只给直接子进程发 SIGTERM 再干等 `close`，孙进程（包装脚本起的 npm/node）装死时整个工具调用不返回。改为 POSIX `detached` + 超时 `process.kill(-pid)` 杀整个进程组并补 SIGKILL、超时**立即**返回；Windows 沿用 `taskkill /T /F`。
- **开着面板就卡**：飞行中的同 URL `apiGet` 复用同一个 promise（设置页/底栏/续推投递器三处同时问 state，原来每次跑 6 个 git 子进程 + 若干文件读并各解析一遍 JSON）；页面隐藏时轮询降频（state 2s→15s、dock 15s→60s、续推 3s→15s）。

#### 变更

- 测试 703 → 712 例（711 过 1 跳过），`npm run accept` 113 → 116 项；新注入段 `powerdsh:system-guard` 进接线断言。

### Linux 桌面驱动（pdsh_desktop）

#### 新增

- **Linux computer use 驱动**：新增 `pdsh_desktop` 工具（第 32 个工具）+ `host/linux-desktop.js`（Node 调度）+ `host/linux-desktop.py`（只读：probe/windows/a11y）+ `host/linux-desktop-input.py`（写：KWin EIS + libei 输入、KWin scripting 窗口操作）。KDE Wayland 环境验证：KWin 窗口列表、AT-SPI 控件树、spectacle 截图、EIS 指针/点击/按键全部可用，无需 root、无需 uinput。
- **写操作闸门**：`click/key/type/scroll/drag/pointer/activate/close/minimize` 必须 `confirm:true`，否则回 `needsConfirm`；不依赖宿主审批（danger-full-access 下审批会被拒）。截图与 a11y 读记账进 `.pdsh/computer.json`，与 `pdsh_computer` 同一本台账。
- **注入提示**：Linux 上检测到 KWin/EIS/AT-SPI/spectacle 时，`powerdsh:computer` 段追加一行 Linux 驱动摘要（约 100 tokens）；面板投影 `/state.computer` 增加 `linux` 能力字段。
- 测试：新增 `test/linux-desktop.test.mjs` 5 例（pickWindow、confirm 闸门、读写集合、假驱动协议/坏输出/超时/缺解释器、能力摘要）；工具数断言 31 → 32。

### pdsh_run 原生 bash

#### 修复

- **Linux/macOS 上 `pdsh_run` 直接不可用**：默认解释器固定 `pwsh`，而这两类机器通常没装；`spawn pwsh ENOENT` 又没有 POSIX 回退，工具表现为「什么命令都跑不了」。默认解释器改为按平台选择（新常量 `DEFAULT_SHELL`：Windows 用 `pwsh`，其余用 `bash`），并新增 `shell=bash` / `shell=sh`。
- **`shell=python` 在 Debian/Ubuntu 上失败**：这些发行版通常只有 `python3` 没有 `python`，而回退候选只有 `python` / `py`。`python3` 已加入 `PYTHON_CANDIDATES` 回退链。

#### 新增

- **bash 的持久会话（persist）**：与 PowerShell 同一约定——包装脚本（`wrapBash`）先快照环境再回放上次的目录与被改过的环境变量，跑完代码后用标记行 + `__PDSH_CWD__` + `__PDSH_ENV__<名字>\t<base64 值>` 回传差值（bash 手拼 JSON 太易错，base64 一行放任意 UTF-8；Node 侧 `extractBashState` 解码）。环境差值由 bash 自己用 `declare -A` 对比，bash 4+ 起可用；老 bash（如 macOS 自带 3.2）自动降级为只回目录。`sh` 是一次性逃生通道（dash 上没有这些扩展），不做状态回放。
- 测试：bash/sh 的 argv 直传、默认解释器按平台选、`wrapBash` 结构、`extractBashState` 解码与坏行不炸、跨调用 persist（环境变量 / cd / 中文目录 / 含引号换行 tab 的值）、一次性执行不泄漏状态。

#### 变更

- 测试 683 → 698 例；`npm run accept` 保持 113 项。

### 加载期防护

#### 修复

- **`host/junk.js` 文档注释提前闭合导致整个插件加载失败**：注释里写了带通配符的路径（`profiles` 下的通配目录），其中的闭合符号提前结束了块注释，剩下的 `package` 在 ESM 严格模式下是保留字 → `Unexpected strict mode reserved word`。`doctor.js` import 了它，于是 `surface.js`、`index.js` 一起炸，宿主侧只表现为「pdsh 的工具全没了」，且不留日志（错误发生在宿主 import 插件阶段）。注释已改写为不触发闭合的写法。
- **`doctor.js` 的 `junk` 检查项从未跑通过**：用了 `readJson` 却没从 `core.js` 导入。`check()` 会把异常转成 `ok:false`，所以表现成「体检报告里永远有一项红」而不是崩溃。已补导入。
- **`foldingStatus` 的用例只在 POSIX 上绿**：`path.join` 在 Windows 上产出反斜杠，而用例拿硬编码的正斜杠键去匹配。已改成用 `path.join` 拼键。

#### 新增（同类问题不再靠运气躲过）

- **加载冒烟测试 `test/load.test.mjs`**：逐个 `import` `host/` 下每个模块与 `index.js`，任何一个语法错/导入错都点名报出来；外加一条块注释扫描，专门抓「多行注释的续行里出现行内闭合符号」这种形状。
- **`npm run accept` 的加载前置**：host 模块 import 失败时不再抛一条像「accept 脚本自己坏了」的栈，而是逐个文件试 import，列出真正坏掉的文件并以退出码 1 结束（后续验收不执行）。同时新增两条机械比对，防止加载冒烟被悄悄删掉：`test/load.test.mjs` 必须存在、README 必须讲它。
- **规则预算点名制（`loadRules().budget.kept` + `droppedRules()`）**：每个规则文件标记 `full / partial / dropped` 与丢失行数，尾注直接写「这些规矩现在**不会**约束我」。
- **体检新增 `rules` 检查**：独立回答「规则是否真的进了注入」，被挤掉的文件点名报红。

#### 修复（预防措施本身也曾失效）

- **`.pdsh/rules.md` 里「改完立刻 import 冒烟」这条规矩，排在 900 token 预算线之外，从未进过注入**——文件在、规矩等于不存在，而且没有任何提示。这次加载事故本该被它拦住。已精简 `rules.md`（删掉与 `powerdsh:coding` / `powerdsh:learning` 段重复的内容），现在 837 token 全部进注入。
- **临时加的全局规则文件与宿主原生注入重复**：宿主每轮已注入「审批关闭 → 不要请求提权」原文，再加一份 214 token 的全局规则只是挤掉项目规则。已删除。

#### 变更

- 测试 677 → 682 例；`npm run accept` 111 → 113 项。

### 系统负载护栏修正（首发前实测发现）

#### 修复

- **护栏误伤正常干活**：旧规则把「负载 / IO PSI 超线」单独判为 busy，而这台机器 IO PSI 长期 50–70%（磁盘慢是常态），闸门于是永久停在 `soft`、`maxExec` 锁在 1，把正常干活一起拦了。改为**内存主导**：只有「可用内存」能独立把状态推到 `soft/hard`，负载与 PSI 降级为加重项（仅在内存也已吃紧时参与）；CPU 吃满但内存充裕只算「跑得慢」不拦。内存读不到时退回旧的综合判定，保持 fail-open。
- **一个工作区的长命令饿死所有工作区**：原先是进程级全局单槽（`createSlotGate`），soft 档 `maxExec=1` 时任一工作区跑一条长命令就独吞唯一槽位，其它工作区的任务只能干等。改为 `createWorkspaceGate`：每个工作区（root）各有一条配额 `systemGuardMaxExec`，总量再受动态上限约束（`per × 活跃工作区数`，封顶 `systemGuardMaxExecGlobal`），不放松对单机的保护。
- **槽位泄漏后永久卡死**：一次没走到 `finally` 的调用（进程被超时 KILL、宿主异常、开发期热重载）会把槽永久占住，之后所有工作区都收到「已有命令在跑」，却没有任何命令真的在跑。新增租约回收（`leaseMs` 默认 15 分钟，长于任何单次命令超时上限 10 分钟，不会误杀正在跑的长命令），并在 `snapshot()` 里暴露 `ageMs` 便于发现泄漏。
- **忙时立刻拒绝会打断正在推进的任务**：模型拿不到执行通道又不愿瞎猜，只好把活交回给用户（「你自己跑一下这条命令」）。新增 `waitForSlot`：拿不到槽先轮询等（`systemGuardWaitMs` 默认 20 秒），等满预算才真拒绝；自动续推在系统忙时改为**推迟重试**（`systemGuardDeferRetryMs` 30 秒、`systemGuardDeferMaxWaitMs` 10 分钟总预算），而不是直接丢掉。注入提示层同步写明「等待不是收尾」。

#### 新增

- 配置 `systemGuardMaxExecGlobal`(6) / `systemGuardMaxDesktopGlobal`(3) / `systemGuardWaitMs`(20000) / `systemGuardDeferRetryMs`(30000) / `systemGuardDeferMaxWaitMs`(600000)。

#### 变更

- `systemGuardMaxExec` 默认值 1 → 2（它现在是**每工作区**配额，不再是全局总量）。

### 求解：provider 如实上报

#### 修复

- **`pdsh_research` 的 provider 字段写死成 `'native'`**：实际走的是 360 搜索（`so360`）或 Bing RSS 兜底（`bing-rss`），面板与投影却一律显示 `native`，出问题时看不出到底哪条路在跑。新增 `researchDebug.provider`，按本轮实际使用的来源汇总（多个来源用 `+` 连接）；某类查询未命中时不写入，避免把旧值当成本轮结果。

### Linux 桌面驱动：截图不打扰用户

#### 修复

- **`pdsh_desktop` 截图会劫持并关掉用户自己开着的 Spectacle 窗口**：spectacle 是 DBus 单实例应用，不带 `-i` 时 `-b` 截图请求会被路由进用户已开的那个实例，并使其退出——UI 上完全看不出发生了什么。截图参数改为 `-b -n -i -o <out>`，每次起独立实例、退出即走，既不劫持也不残留。参数组装抽成导出函数 `screenshotArgs`，用单测钉住「必带 `-i`」这条。

## v0.3.3 — 2026-12-12

### 变更（决策卡无限期等待）

- **决策卡（`ask_user_question` / `computer_ask`）无限期挂起**：只要这一轮弹过卡（以真正调用过的工具为准，不靠结尾文案猜问号），就不再排任何续推——`autoContinueMaxRounds` 轮次闸门、`reflectMaxRounds` 熔断、自检红、续推概率都压不住它，也不留「轮次用完」卡片、没有队列 TTL（2 分钟 / 24 小时）会把它自动收尾或丢弃。任务保持打开，dock 显示「等你回答」，只把这一轮蒸馏成记忆节点。只有用户亲手回答或把会话切到 `close` 才继续。

### 新增（Kilo Code 风格的自定义能力）

- **用户自定义提示词（两级）**：项目 `.pdsh/prompt.md` + 全局 `~/.dsh/powerdsh/prompt.md` 合并注入 `powerdsh:custom` 段；预算 `customPromptTokens`（默认 800 tokens，按行截断并标注）；没有文件时该段是空字符串（零 token）。
- **模式（modes）**：`.pdsh/modes/<name>.md`，frontmatter 支持 `name / description / temperature / topP / maxTokens / reasoningEffort / tools`，正文是角色定义；模式参数优先于项目参数；`tools` 白名单走 `ctx.tools.guard` 强制（`pdsh_*` 与 `ask_user_question` 永远放行，宿主无 guard 时退化为提示层）。
- **模型参数真下发**：`modelTemperature` / `modelTopP` / `modelMaxTokens` / `modelReasoningEffort` 通过宿主 `agent/request` 瀑布并入请求 config（空串/0 = 不覆盖）。
- **工具与路由**：`pdsh_prompt {show|save|clear|mode|params}`；`/pdsh/api?action=prompt` 与 `action=prompt.save` 供面板读写。
- **面板**：设置页新增「用户自定义提示词」编辑框（保存到项目）、当前模式输入（显示可用模式）、temperature/topP/maxTokens/推理档位四个参数输入。
- **致谢**：README 借鉴表新增 `Kilo Code`（https://github.com/Kilo-Org/kilocode）。

### 变更

- 工具 23 → 24；路由动作 33 → 35；新增配置键 `customPrompt` / `customPromptTokens` / `mode` / `modePromptTokens` / `modelTemperature` / `modelTopP` / `modelMaxTokens` / `modelReasoningEffort`。

## v0.3.2 — 2026-12-12

### 新增 / 变更（都围绕「少付一倍钱」）

- **注入摘要可配**：新增 `injectSummaryChars`（默认 32），目录摘要再压一档；本仓库 37 节点实测 3235 → 2762 字符（−14.6%，对比 48 字符）。配合 v0.3.1 的标题去重，目录从 4001 → 2762（**−31%**）。
- **列表 summary 视图**：`pdsh_meeting` / `pdsh_ticket` / `pdsh_backup` 的 `list` 支持 `view:"summary"` 与 `limit`，只回一行投影（id/状态/负责人/大小），正文仍按单条读取。
- **续推 60s 去重**：`continueDedupeMs`（默认 60000）内同一 `taskId` 刚投递过就不再排队，命中记 `auto.deduped`——重复投递就是重复跑一轮。
- **子智能体分片提示压缩**：新增 `host/slices.js`，`pdsh_fanout` 默认把每片压成「3 行目标 + 文件清单 + 验收命令」（`compact:false` 回旧版），并支持每片 `acceptance`。
- **压缩检查点节点**：到线压缩成功后把摘要落成 1 条 `压缩检查点` 记忆节点（`compactCheckpoint`，默认开；同一天同一任务覆盖），压缩后靠检索想起来而不是重读文件。
- **桌面成本拆解**：`/state.computer` 增加 `kinds/textOps/kindsText`（如 `文 2 · 图 1`），底栏与 `pdsh_computer` 建议同一口径——看得见钱花在读文本还是截图上。

## v0.3.1 — 2026-12-12

### 变更

- **注入目录不再重复标题（省 token，默认生效）**：节点 id 形如 `<日期>-<标题 slug>`，压缩模式下重算 slug 一致时省掉标题行；自定 id 保留标题。本仓库 37 个节点实测 **4001 → 3235 字符（−19%，约 400 tokens/轮）**。
- `/state.inject.computer` 自证桌面段成本（`roots/active/chars/tokens`），并在开新会话与状态轮询时热身，避免第一轮空一次（v0.3.0 的补充，已在 `a490214` 发布）。

## v0.3.0 — 2026-12-12

### 新增

- **computer use 集成（省 token 方向）**：新增 `pdsh_computer`（status / plan / note / budget / reset）、系统提示段 `powerdsh:computer`、台账 `.pdsh/computer.json`、只读路由 `/pdsh/api?action=computer` 与底栏桌面用量。桌面能力由 `dsh-codex-style-computer-use` 提供，PowerDSH 只做护栏：便宜阶梯（UIA/OCR 文本优先）、像素计价（1920×1080 ≈ 2765 tokens/张）、按任务截图预算（默认 40 张）、超预算先问人。**没先 plan 的截图也会隐式开一段**，预算不会外漏。
- **注入按需（省 token）**：没装桌面插件时该段是空字符串；装了但最近 45 分钟没有桌面活动时只注入约 100 tokens 的短规则；有桌面活动才展开成带「本次截图 n/40」的完整段。
- **README「借鉴与致谢」（逐版本累积）**：登记 `dsh-peak-cost-mode`、`dsh-union-search`、`billion-context`、`dsh-codex-style-computer-use`、`code-impact-search` 的名称与仓库地址，并写明后续版本继续加、不删旧条目。
- **docs/OPTIMIZATION.md**：把「使用体验与省钱还能往哪优化」写成按收益/代价排序的可执行清单，含负向清单与验收口径。

### 变更

- 工具 22 → 23，路由动作 32 → 33；设置页新增「桌面省 token」开关与「桌面截图预算」（配置 `computerMode` / `computerBudget`）。
- 底栏在桌面运行中显示「桌面 3/12 截图 ≈ 8.3k tok」，超预算变红。

## v0.2.4 — 2026-12-09

### 修复

- **普通自动续推也认「无工作」收尾**：v0.2.3 的 no-work 只挡了反思强制那条线，普通续推（无任务 1/8 → 2/8 → 3/8）还在空转。现在 `continueDecision` 在「无任务/无待办」放行前先过 `isNoWorkTurn`——干净收尾且助手声明「无待办 / 无未完成 / 任务已完成 / 已交付」时，`queue: false, why: 'no-work'`，普通续推不再排。

## v0.2.3 — 2026-12-09

### 修复

- 「无工作」收尾不再触发反思续推：一轮干净收尾（completed）且助手明确声明「无待办 / 无未完成事项 / 任务已完成 / 已交付」时，判成 no-work（不续推、不蒸馏），消除模型被自己的「无未完成事项」逼出新一轮空转的循环。异常（error）收尾不能靠文案脱身，仍判没办完。

## v0.2.2 — 2026-12-09

### 修复

- **反思熔断只数「没办完」的链条**：事办完的那一轮（`completed`）打破链条、轮次重置；异常（`error`）仍是同一链，不重置。已完成的会话不再把 `reflectMaxRounds` 烧完。
- **计数去重**：同一会话同一任务对「同一次跳过/强制」只记一次（`lastSkipped` / `lastForced`），`queued` 与 `fired` 不再 14 vs 16 错位。
- `/state` 新增 `queue` 字段：直接暴露队列条目与 `fresh`（TTL 内 / 已过期），过期未投递时 `lastReason` 标 `stale`，板子看得到「为什么没投」。

## v0.2.1 — 2026-12-07

### 新增

- **反思（reflection）**：一轮结束后判定它有没有把用户的事办完；判成没办完就**强制续推**并**当场蒸馏这一轮**。
  - 触发信号：结尾在抛疑问 / 这一轮异常结束（用户自己按的取消不算）/ **只给了建议或待办却一件没做**（`reflectPromise`，且这一轮没有任何写操作）。
  - 决策卡（`ask_user_question` / `computer_ask`）仍然停下等人，只蒸馏——卡片是「要我拍板」，不是「它在犯犹豫」。
  - 配置：`reflectEnabled` / `reflectForceContinue` / `reflectDistill` / `reflectMaxRounds`（12 轮熔断）/ `reflectPromise`。
- `/pdsh/api?action=state` 返回 `boot{startedAt,pid,commit,branch,root}`：直接回答「正在跑的是哪版」，不必再比进程启动时间和提交时间。
- `/state` 返回 `reflect{checked,unfulfilled,forced,deferred,distilled,skipped,errors,lastReason}`。

### 修复

- 自实现压缩在 `turn/end` 之后仍把刚关闭的轮次写进 `compaction/start`，导致整条会话加载失败（改为 `turn: null`）。
- 压缩报告按会话 id 记账，底栏不再把一次成功的压缩显示成失败。
- 闲置会话按 DSH 的 sessions 目录认项目；打开到线的会话先压缩。

### 工程

- `locale/*.json` 与 `client.js` 内联字典的漂移变成红灯（`locale/*.json and the inline dictionaries agree`），并顺手把 5 处历史漂移对齐。
- 测试从 216 例增到 231 例；`npm run accept` 从 55 项增到 60 项。
