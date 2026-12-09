# 更新日志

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
