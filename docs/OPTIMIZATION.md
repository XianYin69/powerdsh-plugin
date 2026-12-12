# 还能往哪优化：使用体验与省钱（可执行清单）

> 这份文档回答一个问题：PowerDSH 已经做了不少省 token 与体验改进，**下一刀往哪切**。
> 原则只有一条：**能在 `/pdsh/api?action=state` 里找到计数的优化才算数**，没有计数的优化等于没做。

## 0. 口径（别把不可测的东西当卖点）

- 可测的成本只有两类：**注入前缀**（每轮都付，看 `state.inject`）与**工具返回**（一次付一次，看各工具返回的字符数）。
- 「模型想得少」「回答更准」不可测，不作为省 token 的证据；可作为体验指标，但不进账本。
- 现有账本已经在 `/state` 里：`inject`（注入压缩/前缀漂移）、`cost`（反事实省下的 token 与人民币）、`stats`（省下的模型调用/机械产出占比）、`pressure`（上下文压力）、`computer`（桌面预算与截图成本）。

## 1. 已经做完的（基线，别重复做）

| 已做 | 省在哪 | 证据 |
|---|---|---|
| 注入 cap + slim + 确定性压缩 | 每轮注入前缀 | `state.inject.compress` |
| `pdsh_code_map` / `pdsh_code_slice` | 读文件不再整份进上下文 | `stats.codeSavedTokens` |
| 同一轮去重读 | 重复读同一目标 | `state.dedupe` |
| 高峰/全天精简 + 搜索五纪律 | 输出与检索 | `state.cost` |
| 机械蒸馏优先 | 每轮/收尾的模型调用 | `stats.mechanicalShare` |
| 续推概率判定 | 空转轮次 | `state.reflect.calibration` |
| 自实现压缩 | 到线不崩、不花模型调用 | `state.compact` |
| 桌面便宜阶梯 + 截图预算 | 桌面循环的图片 token | `state.computer` |

## 2. 下一刀（按 收益/代价 排序）

### P0：小改动、可立刻记账

1. ✅ **已落地（v0.3.1 + v0.3.2）——注入目录不再为同一句话付两遍钱**：① 自动生成的 id 本身就是标题，压缩模式重算 slug 一致就省掉标题（4001 → 3235 字符，−19%）；② `injectSummaryChars`（默认 32）把每条摘要再压一档（3235 → 2762，−14.6%）。合计 **4001 → 2762（−31%）**。下一步：把默认再压到 24 只有 −8.6% 的边际收益，暂不做。
2. ✅ **已落地（v0.3.2）——大返回的 `summary` 视图**：`pdsh_meeting` / `pdsh_ticket` / `pdsh_backup` 的 `list` 都支持 `view:"summary"` 与 `limit`，只回 id/状态/负责人这类一行投影；正文仍走单条读取。
3. ✅ **已落地（v0.3.2）——续推去重**：`continueDedupeMs`（默认 60s）内同一 `taskId` 刚投递过就不再排队；命中记 `auto.deduped`，不再白跑一轮。

### P1：中等代价、要动数据结构

4. ✅ **已落地（v0.3.2）——子智能体分片提示压缩**：`host/slices.js` 把每片压成「3 行目标 + 文件清单 + 验收命令」，旧的十行长提示保留在 `compact:false`。分片提示的 token 由 `pdsh_fanout` 的 `estimatedPromptTokens` 直接可看。
5. ✅ **已落地（v0.3.2）——压缩后落 checkpoint 节点**：折叠成功且 `compactCheckpoint`（默认开）时，把摘要写成 1 条 `压缩检查点` 记忆节点（同一天同一任务覆盖同一条），之后靠检索想起来。
6. ✅ **已落地（v0.3.2）——桌面钱花在哪可见**：`/state.computer` 增加 `kinds/textOps/kindsText`（`文 2 · 图 1`），底栏与提示同一口径。
7. **面板的性价比视图（剩下的小活）**：把「每轮注入 token 成本」与「本周检索命中次数」放一起，回答「哪一段注入该关」。数据已在 `inject` / `memory`，只差一个比值。

### P2：要宿主能力或外部依赖

7. **真 usage 计价**：`host/tokens.js` 已能抽 `input/output/cacheRead/reasoning`，但多数 provider 只回 input/output；要显示命中/未命中拆分，得宿主把 cache 字段透出来。
8. **语义压缩**：billion-context 那条路线要模型调用，与「离线」冲突；只有在 `distillWithLlm` 打开且配了 `auxProvider/auxModel`（免费模型 hub）时才值得走。

## 3. 使用体验（不花 token 的部分）

- **底栏信息密度**：现在底栏同时挂 8+ 项（分支/压力/续推/压缩/注入/桌面）。低频项（压缩 verdict）应该折叠进 hover，只把「会变红」的留在外面。
- **重启自检变成一条提示**：`boot.commit != 仓库 HEAD` 时底栏直接出一条黄色「需重启」——现在要人主动 `pdsh_doctor` 才知道。
- **失败原因留最近 3 条**：`/state` 的 `reflect/retry/skip` 只保留最后一条，排查时要翻日志。面板显示最近 3 条即可。
- **桌面任务的可见性**：`pdsh_computer` 已把「第几张/预算」写进底栏；下一步是把「这一步在读文本还是在截图」也标出来，用户才知道钱花在哪。

## 4. 负向清单（明确不做）

- 不为省 token 压掉安全警告、不可逆操作确认、报错原文（硬规则已在 `leanPromptSection` / `CODING_POLICY` 里）。
- 不用本地小模型替代主模型写代码：省下的 token 抵不过返工。
- 不把截图降采样到看不清：一次返工比十张截图贵。
- 不为了「看起来省」而少报工具返回：截断必须标 `truncated` 与原文长度。

## 5. 验收方式

- 每条优化落地时，`/pdsh/api?action=state` 必须多一个可读计数；没有计数就等于没做。
- 大批量数据的性能仍以 `npm run bench` 为准（1000 节点下 5 项阈值）。
- 文档与实现同步：`npm run accept` 会挡「README 工具表 / 配置默认值 / 工具数」漂移。
