# 更新日志

## v0.3.3 — 2026-12-12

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
