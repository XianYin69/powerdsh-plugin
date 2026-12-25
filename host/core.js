/**
 * PowerDSH core: project resolution, git plumbing, memory store.
 *
 * Nothing here touches the user's HEAD or index: every commit is built with a
 * throwaway GIT_INDEX_FILE and published with update-ref, and merges are done
 * with `git merge-tree --write-tree` + commit-tree. The working tree is never
 * checked out behind the user's back.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'

export const PDSH_DIR = '.pdsh'
export const MEMORY_BRANCH = 'PowerDSH'
export const DEFAULT_CONFIG = {
  enabled: true,
  /** 备份落点：相对项目根或绝对路径；默认 .pdsh/backups（不进 git）。 */
  backupDir: '.pdsh/backups',
  /** 上次在设置页勾选的插件（profile:name），下次打开面板沿用。 */
  backupPluginNames: [],
  injectEnabled: true,
  injectTokenCap: 2400,
  // 注入极致压缩：目录只留 id + 标题 + 截断摘要，前言压成两行。
  // 细节仍可检索（pdsh_memory_search / pdsh_memory_get），所以这是结构压缩不是丢信息。
  injectCompact: true,
  autoCommit: true,
  journalKeepDays: 0, // 0 = delete the journal as soon as it is distilled
  // A subagent already carries a narrow slice prompt; paying for the project
  // memory directory in every child context is the main avoidable cost.
  injectInSubagents: false,
  orchestrate: true,
  // 进入一个 git 仓库根就自动接管为项目（建 .pdsh/ + PowerDSH 分支），不用先去设置里点授权。
  // 公共默认工作区、盘根、home、临时目录除外（见 surface.js 的 shouldAutoAuthorize）。
  autoAuthorize: true,
  // Auto-continue: after a clean turn ends with an open task, queue one compact
  // directive. Host-side appends are refused in this composition ("cannot
  // append outside a SessionStore"), so an open page delivers it through the
  // composer's own input actions. The page only delivers while the composer is
  // empty and idle, so this cannot overwrite text being typed.
  autoContinue: true,
  // 没有活动任务时也继续推进（"不用我一遍遍喊继续"）。关掉就退回旧语义：
  // 只有 pdsh_task_start 开过任务才会续推。
  autoContinueWithoutTask: true,
  // 新一轮真实用户指令与上一轮零分词重合（换话题）且无活动任务时，
  // 自动用它当 goal 开任务并接着推进；不用手动 pdsh_task_start。关掉退回旧行为。
  autoTaskOnContinue: true,
  // 自动收尾：任务已开、这一轮干净结束且模型明确说「做完了/无待办」时，
  // 不再空转也不把任务永久挂着，而是排一条 close 指令让模型调 pdsh_task_done。
  // 与 autoTaskOnContinue 成对：能自动开就能自动关。关掉退回旧行为（任务挂着等手动收尾）。
  autoCloseTask: true,
  autoContinueMaxRounds: 8,
  autoContinueDelayMs: 2500,
  // 续推先问用户：自动续推排出来的指令先在队列里等用户点头（needConsent），
  // 用户同意才投递。关掉就退回旧行为——排出来就照原路投递，不等确认。
  continueConsent: true,
  // 排队等页面投递的续推指令最长留多久（毫秒）。超过 TTL（2 分钟）没人投递的
  // 指令不再静默丢弃，而是转成「续推待确认」；超过这条上限才真的丢掉。
  continueQueueMaxAgeMs: 24 * 60 * 60 * 1000,
  // 反思：一轮结束时如果发现"没把用户的事办完"（结尾在抛疑问／这一轮异常结束），
  // 就不许停下——强制续推，并把**这一轮**的流水当场蒸馏成记忆节点。
  // 决策卡（ask_user_question / computer_ask）是等我拍板，不是"抛疑问"：照旧暂停，只蒸馏。
  reflectEnabled: true,
  reflectForceContinue: true,
  reflectDistill: true,
  // 反射蒸馏默认先走机械抽取：这一轮改了哪些文件、跑了什么命令、踩了什么错、
  // 定下什么结论，正则就能捞出来。捞够 distillMinFacts 条行动事实就不再调模型，
  // 只有纯讨论、纯提问的轮次才升级到模型摘要。关掉就退回「每轮都调一次模型」。
  distillMechanicalFirst: true,
  distillMinFacts: 2,
  // 反思续推的熔断：连续 N 轮之后停下并留一张决策卡，绝不静默停。
  reflectMaxRounds: 12,
  // 「只给了建议/待办却一件没做」也判成没办完。已经动过手的轮次里出现
  // 「下一步」是回顾，不算承诺——判据见 detectPromise()。
  reflectPromise: true,
  // 机器判据：每轮结束跑项目自己的自检命令（例如 npm test）。红了就是"没办完"，
  // 带着失败尾巴强制续推；绿了不拦。默认空 = 关（不做任何自检）。
  qualityCommand: '',
  qualityTimeoutMs: 300000,
  // 只在有活动任务时才跑自检：没有任务就没有"办完"可言，一轮十几秒不值。
  // 想每轮都跑（含纯问答）就设 false。
  qualityOnlyWhenTask: true,
  // 全天省流（默认开）：不看峰谷，每一轮都注入精简输出段并本地计量
  // 反事实省下的 token 与人民币。纯离线、零模型调用。
  leanOutput: true,
  // 简化思考：注入「有结论就停、不重复论证」的段（默认开，纯提示）。
  leanThinking: true,
  // 任务性质声明：减少对正常工程任务的过度拒答（默认开，纯提示）。
  scopeDeclare: true,
  // 项目规则 .pdsh/rules.md 注入（默认开，缺文件时不占预算）。
  relayRules: true,
  // 规则目录的 token 预算：.pdsh/rules/*.md + 老 rules.md + 模式级 rules（超了按行截断）。
  rulesTokens: 900,
  // Agent 手艺提示词（prompts/*.md：xQc swarm-it、土豆姐提示词）注入（默认开）。
  craftPrompts: true,
  // 逐人开关（设置页「附加功能」）：开=注入那个人的索引片段，关=不注入。
  craftXqc: true,
  craftPoteto: true,
  // 手艺提示词的 token 预算：65 条索引片段约 2332 tokens（只用索引，全文由 pdsh_file 按需读）。
  craftCapTokens: 2400,
  // 工作流索引注入（.pdsh/workflows/*.md 的名字 + 一行说明；正文按需 pdsh_workflow 取）。
  workflows: true,
  // 全局记忆（~/.dsh/powerdsh/nodes）注入开关：跨项目的经验，与项目记忆分开算预算。
  globalMemory: true,
  globalMemoryTokens: 800,
  // 全局蒸馏：把不属于某个项目的经验写进全局记忆（默认开）。
  globalDistill: true,
  // 注入瘦身：记忆目录同标题去重 + 条数上限（确定性，不影响前缀稳定性）。
  injectSlim: true,
  injectMaxEntries: 40,
  // 去重读护栏：同一轮里重复读同一目标直接回上次结果。
  dedupeReads: true,
  // 记忆分支只在本机：装 pre-push 钩子、拒推记忆分支。
  memoryBranchLocalOnly: true,
  // 网络搜索（pdsh_search）：非敏感默认值走项目配置。API key 不写这里——
  // config.save 会把 .pdsh/ commit 进记忆分支，key 必须走全局 config.keys。
  searchEnabled: true,
  searchWebEngine: 'auto', // auto | brave：auto=免 key 的 360+Bing；brave 需在全局配置 key
  searchAcademicProvider: 'crossref', // crossref | openalex | arxiv | semanticscholar
  searchGithubType: 'repos', // repos | issues | code | users
  searchTimeoutMs: 20000,
  searchLimit: 10,
  // SMS 家目录（技能包写到 <smsHome>/skills）；留空则读 env SMS_HOME 或默认位置。
  smsHome: '',
  // 待办接力：把上次 todo_write 里未完成的条目注入（默认开）。
  relayTodos: true,
  // 编程省 token：仓库地图 + 符号切片 + 最小 patch（默认开，纯离线）。
  codingMode: true,
  codeMapMaxChars: 6000,
  codeSliceMaxChars: 4000,
  // 桌面/computer use 护栏（默认开）：装了桌面插件时注入「先读文本后截图」的短规则，
  // 并给一段桌面任务记截图预算。没装插件、或最近没有桌面活动时，注入只有一行/零行。
  computerMode: true,
  // 一段桌面任务允许的截图张数上限（超出先问人，不自动续）。
  computerBudget: 40,
  // 提示音：需要用户注意的时刻响一声。真正的音效/音量/事件勾选在浏览器本地
  // （localStorage），这里只放总开关与内置音效选择，走 config.save 白名单。
  soundEnabled: true,
  soundPreset: 'chime', // chime | bell | click | pop | none
  soundVolume: 0.5, // 0..1
  // 注入目录里每条摘要的截断长度（字符）。越短越省；正文始终能 pdsh_memory_get 取回。
  injectSummaryChars: 32,
  // 巩固：同一个 tag 下至少几条才值得再蒸馏成一条（少于这个数说明还没堆积）。
  consolidateMinGroup: 3,
  // 记忆节点自动合并：存记忆时把关联小点再蒸馏成大点（提高检索效率、省 token）。
  // 属于记忆机制本身，不归入「附加功能」。纯机械压缩零模型调用；
  // autoConsolidateUseModel=true 才额外跑一次模型做语义重写（逐行回查，失败退回机械）。
  autoConsolidate: true,
  autoConsolidateMinGroup: 3,
  autoConsolidateThreshold: 0.15,
  autoConsolidateMaxGroups: 4,
  autoConsolidateUseModel: false,
  // 顺应：收尾时检查新节点与旧结论是否"同一件事、相反说法"，命中就两边都撤出注入目录等裁决。
  conflictCheck: true,
  // 写入时查重：新蒸馏的节点与现存节点标题相似度 ≥ 这个值就改写旧节点，不新建（0 = 关）。
  writeDedupeThreshold: 0.7,
  // 创作闸：收尾必须至少留出一条首次节点（没改写任何旧节点）；纯复述旧结论则拒绝收尾。
  // 默认关：只在项目显式开启时才强制，避免破坏既有收尾习惯。
  requireDistinctNode: true,
  // 元认知盲区：把「只有一条 / 长期没新证据 / 旧结论被推翻没替代」的 tag 注入一行。
  blindSpots: true,
  // 超过这么多天没有新证据的 tag 算「可能过时」。
  blindSpotDays: 90,
  // 求解（L3）：任务执行时联网拓扑解空间。关掉后 pdsh_search {mode:"solve"} 直接拒绝，不联网。
  research: true,
  // 强制使用会议室（附加功能，默认关）：开启后注入硬性流程段——规划/取舍/重大动作
  // 必须先 pdsh_multimind / pdsh_meeting 开会收敛决议，行动项一律 pdsh_ticket 派单跟踪；
  // 未收敛的会议与未完成工单不算收尾。纯提示层强制，不拦工具、不拦收尾。
  meetingEnforce: false,
  // ── 网络漫游（附加功能，默认全关）──
  // 常驻循环：纯 HTTP 搜索抓取 + 机械抽取写记忆节点，不花模型钱；只有过关的
  // 少数命中才排队深挖，交给 Agent 深读一轮。整套机制自带每日请求/字节/深挖
  // 三本预算，到线即停。
  // **话题自己找**：从记忆索引的标签/标题派生种子（冷启动用兜底技术词），
  // 搜过的种子记进 roam.json，下一轮自然换下一个——不需要用户填查询词，
  // 也没有域名黑白名单（用户拍板：自行漫游）。
  roamEnabled: false,
  roamIntervalMs: 30 * 60 * 1000, // 两轮之间的最短间隔
  roamSeedsPerRound: 3, // 每轮最多搜几个种子
  roamSeeds: '', // 额外种子词（可选，换行或逗号分隔）；留空 = 全靠记忆派生 + 兜底词
  roamTimeoutMs: 20000,
  roamMaxHitsPerSeed: 3, // 每个种子取前几条命中
  roamFetchDepth: 3, // 每轮最多抓几条正文（抓正文是漫游里最贵的动作）
  roamMaxBytesPerPage: 64 * 1024, // 单次抓正文的字节上限；超出的部分断流丢弃
  roamRequestsPerDay: 40, // 每日请求预算
  roamBytesPerDay: 2 * 1024 * 1024, // 每日抓取字节预算
  roamMinScore: 0.5, // 垃圾闸门：种子词在标题+摘要里的命中比例低于此不写节点
  roamMinBodyChars: 300, // 垃圾闸门：有效文本（正文摘录或搜索摘要）短于此不写节点
  roamDeepEnabled: false, // 深挖总开关（交给 Agent 深读，会花模型钱；默认关）
  roamDeepBudgetPerDay: 3, // 深挖每日条数（独立于搜索/抓取预算的花费上限）
  // ── 能力增强：大模型 UI 制作与验证（默认关，结构化 → 代码 → DOM/a11y 验证）──
  // 让模型用结构化 JSON 规格描述界面，由确定性代码渲染成 HTML，再用静态规则
  // 与可选的真实 DOM/a11y 探针验证；默认不截图，截图只作人工兜底。
  uiStudioEnabled: false,
  uiStudioDom: false, // 默认只跑离线静态验证；打开才经 CDP 连已开浏览器做 DOM/a11y 求值
  uiStudioAesthetic: true,
  uiStudioRuntime: false, // 把生成的源码交给目标框架真实工具链（qmllint / py_compile / dart analyze），默认关 // 审美增强（frontend-design skill）：结构化渲染时同时识别 AI 模板脸并注入审美规则
  // ── 过程时间线 ──
  // 只追加的事件流水（.pdsh/timeline.jsonl）：改了哪些文件、跑了什么命令、踩了
  // 什么错、何时拍板、何时收尾。全部本地、只读，写盘前脱敏。
  timelineEnabled: true,
  // ── 项目摘要（pdsh_digest）──
  // 把成本/统计/工单/记忆/时间线合成一页简报；定时摘要按间隔在 host 常驻循环里跑。
  digestEnabled: false,
  digestIntervalMs: 24 * 3600 * 1000, // 定时摘要的最短间隔
  digestWindowDays: 7, // 摘要覆盖的天数
  // ── 自动回归闭环（人在回路旁）──
  // 模型自己转：跑满意判据 → 按修正项改 → 再跑判据，不逐轮要人确认；
  // 人设定目标与满意标准、可随时叫停、僵局时提卡，不自动回滚、不删数据。
  regressionEnabled: false,
  regressionCommand: '', // 满意判据命令，例如 `npm test`
  regressionMaxRounds: 8, // 最大自动轮次，到线停下交卡
  regressionNoProgressRounds: 3, // 连续这么多轮无进展即停
  regressionSameSignatureRounds: 3, // 判据反复红在同一处达到这个次数即停
  regressionConsecutiveGreen: 2, // 连续这么多轮全绿且无未修项即收敛
  regressionTimeoutMs: 120000, // 单轮判据超时
  // ── 预算真闸门 ──
  // 把离线记账升级成控制：本轮 token / 模型调用 / 估算金额任一条到线即停，
  // 产出可直接交给 pdsh_issue 的决策卡载荷。0 = 该条不设限（默认全关）。
  budgetMaxTokens: 0,
  budgetMaxCalls: 0,
  budgetMaxYuan: 0,
  // ── 失败 → runbook 沉淀 ──
  // 同一失败指纹累计到阈值就自动沉淀一条排错条目，下次同类错误直接给已验证解法。
  runbookEnabled: false,
  runbookMinHits: 2,
  // ── 记忆双向链接 ──
  // 记忆正文里的 [[节点id]] 成为显式引用，可查反向链接与图谱；默认开，只读。
  linksEnabled: true,
  // 续推去重：同一 taskId 刚投递过就不重复排队（重复投递 = 重复跑一轮 = 重复付钱）。
  continueDedupeMs: 60000,
  // 到线压缩后落一条 checkpoint 记忆节点：压缩丢掉的那段上下文靠它「想起来」，
  // 而不是回头重复读文件。同一天同一任务重压会覆盖同一条，不堆垃圾。
  compactCheckpoint: true,
  // 用户自定义提示词（.pdsh/prompt.md 与 ~/.dsh/powerdsh/prompt.md）注入开关。
  customPrompt: true,
  // 自定义指令每级允许的 token 预算（超了按行截断并标注）。
  // 800 太小：用户写的「必须内容不许省」这类规则落在后半段会被整段砍掉，
  // 模型拿到的提示词是残缺的——这正是「金玉其外败絮其中」的提示词根因。
  customPromptTokens: 3000,
  // 当前模式（.pdsh/modes/<name>.md）；空 = 没有模式。
  mode: '',
  // 模式角色定义的 token 预算。
  modePromptTokens: 600,
  // 会话模型参数（空串/0 = 不覆盖，交给宿主默认）。模式的同名参数优先。
  modelTemperature: '',
  modelTopP: '',
  modelMaxTokens: 0,
  modelReasoningEffort: '',
  // 峰谷口径只在显式打开时才用（默认关：省 token 是常态，不按档位做事）。
  peakCostMode: false,
  peakWeekendValley: true,
  // Record each finished turn of the dialogue into the task journal: the raw
  // material distillation works from. Deleted together with the journal when
  // the task closes, so it never outlives the session that produced it.
  journalTurns: true,
  journalTurnMaxChars: 4000,
  journalKeepTurns: 40, // ad-hoc 流水只留最近 N 轮（任务流水在收尾时整份删除）
  // Optional: when `pdsh_task_done` is called WITHOUT nodes, ask the model to
  // distill the task journal into nodes. Costs one model call per task, so it is
  // off unless the user turns it on.
  distillWithLlm: false,
  distillMaxNodes: 4,
  // 插件自己发起的那几次模型调用（反思蒸馏 / 到线蒸馏 / 压缩摘要）单独走哪条路由。
  // 它们只做抽取和摘要，跟会话主体共用同一个贵模型是浪费：填了 provider + model
  // 就走这条（例如挂在 profile 上的免费模型 hub），留空保持旧行为——跟着当前会话
  // 自己的 requestContext。两个都填才生效。
  auxProvider: '',
  auxModel: '',
  // 上下文压力到这条线就强制压缩（0 或 1 表示关掉）；压缩前先蒸馏流水，免得知
  // 识随被折叠的历史一起消失。0.5 = 一半窗口。
  compactAtPressure: 0.5,
  // 到线时是否顺手蒸馏（真正花模型调用的那步仍由 distillWithLlm 把关）。
  compactDistill: true,
  // 宿主没有 compaction 实现时，由 PowerDSH 自己折叠会话（协议与官方后端一致）。
  // 只在能算出平衡切点时动手，失败一律追加 compaction/end{error} 并放弃。
  selfCompaction: true,
  // 到线压缩默认走确定性摘要：折叠发生在压力到线时，摘要只是续命用，事实已经
  // 先蒸馏进记忆节点了，不值得再花一次模型调用。关掉才回到模型摘要（模型失败
  // 时仍回落同一份机械摘要）。
  compactMechanicalFirst: true,
  compactionRetainTail: 24,
  compactionMinNodes: 12,
  // Inject the "user-first, think, verify, search" working policy into every
  // session of this profile.
  universalPrompt: true,
  // Cap what the host-side fetch tool writes back into the context.
  fetchMaxChars: 6000,
  downloadMaxBytes: 50 * 1024 * 1024,
  // ---- 垃圾信息处理机制（统一配置门面；默认只报告/只识别，不落手）----
  // 记忆注入去噪：注入目录里带 superseded/conflict/stale/空摘要的节点不进目录，
  // 只标记不删除（检索仍可召回）。关掉就退回旧行为。
  junkMemoryFilter: true,
  junkMinSummaryChars: 8,
  // 内容垃圾扫描：默认关。开了也只识别、给命中位置，不拦截不执行；外部文本是不可信数据。
  junkContentFilter: false,
  junkContentRules: [],
  junkContentWhitelist: [],
  // 过程行折叠是 DSH profile 侧开关，这里只做只读观测，不在插件里代改。
  junkFoldingObserve: true,
  // ---- 系统负载护栏（防 DSH 把机器拖到假死/卡顿）----
  // 内存主导：只有可用内存能把状态推到 soft/hard，负载与 IO PSI 是加重项
  // （只在内存也吃紧时参与）——这台机器 IO PSI 长期 50~70%，旧规则会永久误拦。
  // 并发按工作区配额 + 跨工作区总上限，一个工作区的长命令不再饿死其它工作区。
  systemGuard: true,
  systemGuardLoadPerCpu: 1.5,
  systemGuardMemFreeRatio: 0.12,
  systemGuardPsiAvg10: 40,
  systemGuardMaxExec: 2,
  systemGuardMaxDesktop: 1,
  systemGuardMaxExecGlobal: 6,
  systemGuardMaxDesktopGlobal: 3,
  // 拿不到并发槽时先等一会儿再拒（立刻拒会打断正在推进的任务，模型只好把活交回给用户）。
  systemGuardWaitMs: 20000,
  // 系统忙时续推改为"推迟重试"，而不是丢掉：忙只是晚一会儿，不是不做了。
  systemGuardDeferRetryMs: 30000,
  systemGuardDeferMaxWaitMs: 600000,
  systemGuardSampleTtlMs: 3000,
  // ---- pdsh_run 跳出护栏（防对话反复执行同一条命令/连续失败卡在原地）----
  execLoopGuard: true,
  execRepeatMax: 3,
  execRepeatWindowMs: 120000,
  execFailStreakMax: 5,
  // ---- 重复输出 / 重复思考熔断（一次生成内部的复读，在流式阶段就掐断）----
  // 输出判据：单元最短长度、最少连续重复次数、周期上限（字符）。
  // 单元最短 2：单字符数字/标点在正常文本里密集出现（如构建号 `00-0000000000`），
  // 不能当复读证据；findRepetition 内部还会排除纯单字符平凡单元。
  repeatGuard: true,
  repeatOutputMinUnit: 2,
  repeatOutputMinRepeats: 4,
  repeatOutputPeriodMax: 120,
  // 思考判据：阈值更宽，避免把合理的反复引用误判成复读。
  repeatThinkingMinUnit: 6,
  repeatThinkingMinRepeats: 5,
  repeatThinkingPeriodMax: 240,
  // 两个通道各自留多长的尾部做判据；思考字符上限默认 0（不按长度熔断）。
  repeatWindowChars: 4096,
  repeatThinkingMaxChars: 0,
  // 重复熔断后最多恢复几轮（默认 3）；模型恢复正常输出后计数归零。
  repeatRecoveryMaxRounds: 3,
  // pdsh_run 的默认解释器覆盖（exec.js 的 configureExec 入口）；空串 = 按平台选
  // （win32 → pwsh，其余 → bash）。
  execDefaultShell: '',
  // pdsh_run 子进程隔离：放进独立 systemd user scope 并设内存硬限。
  // 不隔离时子进程继承 DSH 自己的 scope，而该 scope OOMPolicy=stop——
  // 其中任何一个进程被内核 OOM 杀掉，systemd 会停掉整个 scope（宿主被连坐）。
  execIsolate: true,
  // 内存硬限（MB）：0 = 不设。超限由内核在该 scope 内动手，不拖垮整台机器。
  execMemoryMaxMb: 4096,
  // swap 硬限（MB）：0 = 不许用 swap（配合 MemoryMax 才能让超限立刻 OOM 在子进程身上）。
  execMemorySwapMaxMb: 0,
}

// ---------------------------------------------------------------- utilities

/**
 * win32 上 execFile 不经过 shell：`.cmd` / `.bat` 是包装脚本，必须交给 cmd 解释器，
 * 否则 CreateProcess 直接报 ENOENT/EINVAL。抽成纯函数，两个平台都能单测。
 */
export function needsCmdWrapper(command, platform = process.platform) {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(String(command ?? '').trim())
}

export function run(cmd, args, opts = {}) {
  let bin = cmd
  let argv = args
  if (needsCmdWrapper(cmd, opts.platform ?? process.platform)) {
    // /d 跳过 AutoRun；/s + /c 把整条命令当一行（参数原样排在命令之后，由 cmd 展开）。
    bin = 'cmd'
    argv = ['/d', '/s', '/c', cmd, ...(args ?? [])]
  }
  // exec 可注入：单测能钉住「win32 上 .cmd 被 cmd /d /s /c 包一层」而不真起进程。
  const exec = opts.exec ?? execFile
  return new Promise((resolve) => {
    exec(
      bin,
      argv,
      {
        cwd: opts.cwd,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: opts.env ?? process.env,
        timeout: opts.timeout ?? 120_000,
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error?.code ?? 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        })
      },
    )
  })
}

export const git = (cwd, ...args) => run('git', args, { cwd })

export async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

export async function readJson(p, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'))
  } catch {
    return fallback
  }
}

export async function writeText(p, text) {
  await fs.mkdir(path.dirname(p), { recursive: true })
  await fs.writeFile(p, text, 'utf8')
}

export async function writeJson(p, value) {
  await writeText(p, `${JSON.stringify(value, null, 2)}\n`)
}

export const nowIso = () => new Date().toISOString()

export function slug(input, max = 48) {
  const s = String(input ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
  return s || 'node'
}

/** Rough token estimate: CJK is ~1 token per char, latin ~1 per 3.5 chars. */
export function estimateTokens(text) {
  const s = String(text ?? '')
  let cjk = 0
  for (const ch of s) if (ch.codePointAt(0) > 0x2e80) cjk += 1
  const rest = s.length - cjk
  return Math.ceil(cjk + rest / 3.5)
}

export function sha1(text) {
  return crypto.createHash('sha1').update(String(text), 'utf8').digest('hex')
}

export function dshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

/**
 * A session's project, remembered on disk.
 *
 * The board asks about conversations that are not running (the dock polls every
 * 15s), and a not-live agent has no workspace entry to read: without this file
 * those conversations fell back to the *registry default*, so the dock showed a
 * project the user was not in. Last resolved truth wins, and the map is capped.
 */
export function sessionRootsPath() {
  return path.join(dshHome(), 'powerdsh', 'session-roots.json')
}

export async function readSessionRoots() {
  const raw = await readJson(sessionRootsPath(), { sessions: {} })
  const sessions = raw && typeof raw.sessions === 'object' && raw.sessions ? raw.sessions : {}
  return sessions
}

export async function rememberSessionRoot(sessionId, root, source) {
  if (!sessionId || !root) return undefined
  const sessions = await readSessionRoots()
  const next = { ...sessions, [sessionId]: { root, source: source ?? null, at: nowIso() } }
  const keys = Object.keys(next)
  const capped = keys.length > 200 ? Object.fromEntries(keys.slice(-200).map((key) => [key, next[key]])) : next
  await writeJson(sessionRootsPath(), { sessions: capped })
  return capped[sessionId]
}

/**
 * Undelivered continuation directives, remembered on disk.
 *
 * The queue lives in memory so an open page can pick a directive up, but it used
 * to die with the process: closing the page past the TTL dropped it, and a host
 * restart lost every one. Same shape as session-roots.json — a capped map keyed
 * by session id.
 */
export function continueQueuePath() {
  return path.join(dshHome(), 'powerdsh', 'continue-queue.json')
}

export async function readContinueQueue() {
  const raw = await readJson(continueQueuePath(), { sessions: {} })
  return raw && typeof raw.sessions === 'object' && raw.sessions ? raw.sessions : {}
}

/** Newest 200 win: an undelivered directive is only useful for a while anyway. */
export async function writeContinueQueue(sessions) {
  const entries = Object.entries(sessions ?? {}).filter(([id, entry]) => Boolean(id) && entry && typeof entry === 'object')
  const capped = entries.length > 200 ? entries.slice(-200) : entries
  const next = Object.fromEntries(capped)
  await writeJson(continueQueuePath(), { sessions: next })
  return next
}

export function registryPath() {
  return path.join(dshHome(), 'powerdsh', 'projects.json')
}

/** Per-session switch: whether PowerDSH is active for one conversation. */
export function sessionsPath() {
  return path.join(dshHome(), 'powerdsh', 'sessions.json')
}

export async function readSessionPrefs() {
  const data = await readJson(sessionsPath(), { sessions: {} })
  return data?.sessions && typeof data.sessions === 'object' ? data.sessions : {}
}

/**
 * Merge one field into a session entry.
 *
 * The entry carries more than one switch (PowerDSH on/off, and how the session
 * may continue), so rewriting the whole entry would silently reset whatever
 * the caller did not mention — turning the continuation switch off must not
 * turn PowerDSH back on for that session.
 */
async function updateSessionPref(sessionId, mutate) {
  const sessions = await readSessionPrefs()
  if (!sessionId) return sessions
  const prev = sessions[sessionId]
  const base = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {}
  sessions[sessionId] = { ...base, ...(mutate(base) ?? {}), updatedAt: nowIso() }
  const entries = Object.entries(sessions).slice(-500)
  await writeJson(sessionsPath(), { sessions: Object.fromEntries(entries) })
  return sessions
}

export async function writeSessionPref(sessionId, enabled) {
  return updateSessionPref(sessionId, () => ({ enabled: Boolean(enabled) }))
}

/** The two ways a session may continue: another round, or the finish route. */
export const CONTINUE_MODES = Object.freeze(['continue', 'close'])

/** Anything that is not an explicit "close" means "continue". */
export function normalizeContinueMode(mode) {
  return String(mode ?? '').trim() === 'close' ? 'close' : 'continue'
}

/**
 * Remember how this session wants to continue.
 *
 * It lives in the same session entry as the on/off switch: one file per
 * session, and no second migration whenever a new switch shows up.
 */
export async function writeSessionContinueMode(sessionId, mode) {
  const next = normalizeContinueMode(mode)
  return updateSessionPref(sessionId, (base) => ({
    enabled: base.enabled !== false,
    continueMode: next,
  }))
}

/**
 * 全局作用域哨兵。
 *
 * 项目级的东西都长在 `<root>/.pdsh/` 下；全局级的长在 `~/.dsh/powerdsh/` 下。
 * 与其把每个函数都改成「project | global」双实现，不如让 `pdshDir()` 认一个
 * 哨兵根：传 GLOBAL_SCOPE 就落到全局目录，其余路径派生（nodes/index/modes/rules/
 * workflows/config）全部自动跟着走，老的调用点一行都不用改。
 *
 * 全局作用域没有 git：提交、worktree、任务这些都只属于项目。
 */
export const GLOBAL_SCOPE = '~global'
export const isGlobalScope = (root) => String(root ?? '') === GLOBAL_SCOPE
/** 把 scope 参数解析成真正的根：global → 哨兵，project → 会话根。 */
export function scopeRoot(scope, projectRoot) {
  return String(scope ?? '').toLowerCase() === 'global' ? GLOBAL_SCOPE : projectRoot
}

export const globalDir = () => path.join(dshHome(), 'powerdsh')
export const pdshDir = (root) => (isGlobalScope(root) ? globalDir() : path.join(root, PDSH_DIR))

/**
 * 把「相对 .pdsh 的路径」（节点文件里记的就是 `.pdsh/nodes/<id>.md`）解析成绝对路径。
 * 全局作用域下 `.pdsh/` 前缀换成 `~/.dsh/powerdsh/`，所以同一份索引格式两边通用。
 */
export function resolveScopedPath(root, relative) {
  const text = String(relative ?? '')
  if (!isGlobalScope(root)) return path.join(root, text)
  return path.join(globalDir(), text.replace(/^\.pdsh[\\/]/, ''))
}
export const configPath = (root) => path.join(pdshDir(root), 'config.json')
export const statePath = (root) => path.join(pdshDir(root), 'state.json')
export const nodesDir = (root) => path.join(pdshDir(root), 'nodes')
export const indexDir = (root) => path.join(pdshDir(root), 'index')
export const journalDir = (root) => path.join(pdshDir(root), 'journal')
export const tasksDir = (root) => path.join(pdshDir(root), 'tasks')

// ---------------------------------------------------------------- registry

export async function readRegistry() {
  const data = await readJson(registryPath(), { projects: [] })
  return Array.isArray(data?.projects) ? data.projects : []
}

export async function upsertRegistry(entry) {
  const projects = await readRegistry()
  const rest = projects.filter((p) => p.root !== entry.root)
  rest.unshift(entry)
  await writeJson(registryPath(), { projects: rest.slice(0, 64) })
  return rest.slice(0, 64)
}

// ---------------------------------------------------------------- git layer

export async function revParse(root, rev) {
  const r = await git(root, 'rev-parse', '--verify', '--quiet', rev)
  return r.ok ? r.stdout.trim() : undefined
}

export async function treeOf(root, commit) {
  const r = await git(root, 'rev-parse', `${commit}^{tree}`)
  return r.ok ? r.stdout.trim() : undefined
}

export async function hasCommits(root) {
  return Boolean(await revParse(root, 'HEAD'))
}

export async function ensureBranch(root, branch, fromRef = 'HEAD') {
  const tip = await revParse(root, `refs/heads/${branch}`)
  if (tip) return { ok: true, created: false, tip }
  const base = await revParse(root, fromRef)
  if (!base) return { ok: false, reason: `no commit to cut ${branch} from (${fromRef} is empty)` }
  const created = await git(root, 'branch', branch, base)
  if (!created.ok) return { ok: false, reason: created.stderr.trim() || 'git branch failed' }
  return { ok: true, created: true, tip: base }
}

/**
 * Commit the given paths onto `branch` without touching HEAD or the real index.
 * `paths` are repo-relative; pass ['.pdsh'] to snapshot only plugin data.
 */
export async function commitPathsToBranch(root, branch, paths, message) {
  const tip = await revParse(root, `refs/heads/${branch}`)
  if (!tip) return { ok: false, reason: `branch ${branch} does not exist` }
  const tmpIndex = path.join(os.tmpdir(), `pdsh-idx-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
  try {
    const read = await run('git', ['read-tree', tip], { cwd: root, env })
    if (!read.ok) return { ok: false, reason: `read-tree: ${read.stderr.trim()}` }
    // 备份不是记忆：`.pdsh/backups` 里的 gzip 快照不进记忆分支，否则每次快照都翻倍。
    const excludes = paths.filter((item) => item === '.pdsh' || item.startsWith('.pdsh/')).map((item) => ':(exclude)' + item.replace(/\/$/, '') + '/backups')
    const add = await run('git', ['add', '-A', '-f', '--', ...paths, ...excludes], { cwd: root, env })
    if (!add.ok) return { ok: false, reason: `add: ${add.stderr.trim()}` }
    const written = await run('git', ['write-tree'], { cwd: root, env })
    if (!written.ok) return { ok: false, reason: `write-tree: ${written.stderr.trim()}` }
    const treeId = written.stdout.trim()
    const parentTree = await treeOf(root, tip)
    if (treeId === parentTree) return { ok: true, changed: false, commit: tip }
    const commit = await run('git', ['commit-tree', treeId, '-p', tip, '-m', message], { cwd: root })
    if (!commit.ok) return { ok: false, reason: `commit-tree: ${commit.stderr.trim()}` }
    const sha = commit.stdout.trim()
    const upd = await run('git', ['update-ref', `refs/heads/${branch}`, sha], { cwd: root })
    if (!upd.ok) return { ok: false, reason: `update-ref: ${upd.stderr.trim()}` }
    return { ok: true, changed: true, commit: sha }
  } finally {
    await fs.rm(tmpIndex, { force: true }).catch(() => {})
  }
}

/** Merge `from` into `into` through plumbing; never checks anything out. */
export async function mergeBranchInto(root, into, from, message) {
  const fromTip = await revParse(root, `refs/heads/${from}`)
  if (!fromTip) return { ok: false, reason: `branch ${from} does not exist` }
  const intoTip = await revParse(root, `refs/heads/${into}`)
  if (!intoTip) return { ok: false, reason: `branch ${into} does not exist` }
  // Already contained?
  const contained = await git(root, 'merge-base', '--is-ancestor', fromTip, intoTip)
  if (contained.ok) return { ok: true, changed: false, commit: intoTip, note: 'already-merged' }

  const merged = await git(root, 'merge-tree', '--write-tree', '--name-only', into, from)
  if (!merged.ok) {
    return {
      ok: false,
      conflict: true,
      reason: 'merge-tree reported a conflict',
      detail: `${merged.stdout}\n${merged.stderr}`.slice(0, 4000),
    }
  }
  const treeId = merged.stdout.split('\n')[0].trim()
  const parentTree = await treeOf(root, intoTip)
  if (treeId === parentTree) return { ok: true, changed: false, commit: intoTip, note: 'tree-identical' }
  const commit = await run('git', [
    'commit-tree', treeId, '-p', intoTip, '-p', fromTip, '-m', message,
  ], { cwd: root })
  if (!commit.ok) return { ok: false, reason: `commit-tree: ${commit.stderr.trim()}` }
  const sha = commit.stdout.trim()
  const upd = await git(root, 'update-ref', `refs/heads/${into}`, sha)
  if (!upd.ok) return { ok: false, reason: `update-ref: ${upd.stderr.trim()}` }
  return { ok: true, changed: true, commit: sha }
}

export async function tagCommit(root, tag, commit, message) {
  const exists = await revParse(root, `refs/tags/${tag}`)
  const args = exists
    ? ['tag', '-f', '-a', tag, commit, '-m', message]
    : ['tag', '-a', tag, commit, '-m', message]
  const r = await git(root, ...args)
  return { ok: r.ok, reason: r.ok ? undefined : r.stderr.trim() }
}

export async function currentBranch(root) {
  const r = await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')
  return r.ok ? r.stdout.trim() : undefined
}

export async function dirtyPaths(root, limit = 50) {
  const r = await git(root, 'status', '--porcelain=v1', '-z')
  if (!r.ok) return []
  return r.stdout
    .split('\0')
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .slice(0, limit)
}

// ---------------------------------------------------------------- project

/**
 * The project root is the *workspace* directory, never the session cwd: a
 * session can run in a subdirectory or a worktree, while `.pdsh/` and the
 * PowerDSH branch belong to exactly one repository root.
 */
export async function resolveSessionRoot(ctx, session) {
  let cwd
  try {
    cwd = ctx?.workingDirectory?.get?.(session)
  } catch {
    cwd = undefined
  }
  let workspaces = []
  try {
    workspaces = ctx?.workspaceRegistry?.list?.() ?? []
  } catch {
    workspaces = []
  }
  const sid = session?.id
  const members = workspaces.filter((w) => Array.isArray(w.sessionIds) && sid && w.sessionIds.includes(sid))
  const cleanPath = (w) => String(w?.path ?? '').replace(/[\\/]+$/, '')
  const under = (w) => {
    const p = cleanPath(w)
    if (!p || !cwd) return false
    return cwd === p || cwd.startsWith(`${p}${path.sep}`) || cwd.startsWith(`${p}/`)
  }
  // Moving a session to another workspace leaves the old membership behind, so
  // membership alone names the project the session *was* in (the dock kept
  // showing the previous workspace for exactly that reason). The directory the
  // session actually runs in wins; membership is the fallback for a cwd outside
  // every workspace (a task worktree), which must still resolve to its repo.
  if (cwd) {
    const byLength = workspaces.filter(under).sort((a, b) => cleanPath(b).length - cleanPath(a).length)
    const member = byLength.find((w) => members.includes(w))
    if (member?.path) return { root: member.path, source: 'workspace-session', sessionCwd: cwd }
    if (byLength[0]?.path) return { root: byLength[0].path, source: 'workspace-ancestor', sessionCwd: cwd }
  }
  if (members[0]?.path) return { root: members[0].path, source: 'workspace-session', sessionCwd: cwd }
  if (cwd) return { root: cwd, source: 'session-cwd', sessionCwd: cwd }
  return { root: undefined, source: 'unresolved', sessionCwd: undefined }
}

export async function validateProject(root) {
  if (!root) return { ok: false, issues: ['no-project-root'] }
  const stat = await fs.stat(root).catch(() => null)
  if (!stat?.isDirectory()) return { ok: false, issues: ['missing-dir'] }
  const top = await git(root, 'rev-parse', '--show-toplevel')
  if (!top.ok) return { ok: false, issues: ['not-a-git-repo'] }
  if (path.resolve(top.stdout.trim()) !== path.resolve(root)) {
    return { ok: false, issues: [`not-repo-root:${top.stdout.trim()}`] }
  }
  if (!(await hasCommits(root))) return { ok: false, issues: ['empty-repo'] }
  const cfg = await readJson(configPath(root), null)
  // authorized = 项目已接管（有配置文件）且没有被显式关掉。覆盖层种子不含
  // enabled（默认 true），所以只看合并值会把未接管仓库误判成已授权。
  const merged = await loadConfig(root)
  return { ok: true, issues: [], authorized: Boolean(cfg) && merged.enabled !== false, config: cfg }
}

/**
 * 任务 worktree（`.git` 是文件：`gitdir: <主项目>/.git/worktrees/<name>`）→ 主项目根。
 *
 * 配置是**项目级**的，不是 worktree 级：worktree 里的 `.pdsh/config.json` 只是
 * 记忆分支创建时的快照，之后设置页改的值不会同步进去。之前运行在 worktree 的
 * 会话读到的就是这份旧快照（没有新键 → 一律回落默认），表现成「设置自动恢复默认」。
 *
 * @returns 主项目根；不是 worktree 返回 null。
 */
export async function worktreeMainRoot(root) {
  const dir = String(root ?? '')
  if (!dir || isGlobalScope(dir)) return null
  const gitFile = path.join(dir, '.git')
  const stat = await fs.stat(gitFile).catch(() => null)
  if (!stat?.isFile()) return null
  const text = await fs.readFile(gitFile, 'utf8').catch(() => '')
  const match = /^gitdir:\s*(.+)$/m.exec(text)
  if (!match) return null
  const gitdir = match[1].trim()
  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`
  const at = gitdir.lastIndexOf(marker)
  if (at < 0) return null
  const main = gitdir.slice(0, at)
  if (!main) return null
  const ok = await fs.stat(path.join(main, '.git')).catch(() => null)
  return ok ? main : null
}

/** 全局层不下发的键：启用状态、授权、备份路径与插件选择是每个仓库自己的事实。 */
const GLOBAL_CONFIG_DENY = ['enabled', 'autoAuthorize', 'backupDir', 'backupPluginNames']
/** 配置文件里的记账键：不参与「覆盖」语义。 */
const CONFIG_BOOKKEEPING = ['createdAt', 'updatedAt', 'configLayer']

/**
 * 只读某个作用域自己落盘的那份（不含默认值、不做上层合并）。
 * config.save 的写基底用它：把合并结果写回会把全局值固化进项目文件，
 * 项目从此永远盖住全局——这是「设置改一次只落一个项目」的根源之一。
 */
export async function readRawConfig(root) {
  const scoped = (await worktreeMainRoot(root).catch(() => null)) ?? root
  return (await readJson(configPath(scoped), null)) ?? {}
}

/**
 * 项目层只保留「显式覆盖」。configLayer:2 的文件整份都是覆盖；
 * 老脚手架写满全量默认值的快照按「与 DEFAULT 不同 = 覆盖」读，
 * 等于默认值的键回落到全局/默认层——否则全量快照会把全局设置整片盖回去。
 */
export function projectOverrides(raw) {
  const overridesOnly = raw?.configLayer === 2
  const overrides = {}
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (CONFIG_BOOKKEEPING.includes(key)) continue
    if (overridesOnly) {
      overrides[key] = value
      continue
    }
    if (!(key in DEFAULT_CONFIG)) {
      overrides[key] = value // 旧版残留键原样保留（doctor 负责点名）
      continue
    }
    if (JSON.stringify(value) !== JSON.stringify(DEFAULT_CONFIG[key])) overrides[key] = value
  }
  return overrides
}

/** 把 patch 写进某作用域自己的覆盖层（不掺全局/默认值），返回写入后的文件内容。 */
export async function saveConfigPatch(root, patch) {
  const raw = await readRawConfig(root)
  const next = { ...(isGlobalScope(root) ? { ...raw } : projectOverrides(raw)), ...(patch ?? {}) }
  if (!isGlobalScope(root)) next.configLayer = 2
  next.updatedAt = nowIso()
  await writeJson(configPath(root), next)
  return next
}

export async function loadConfig(root) {
  // 任务 worktree 读主项目的配置：设置页改一次要在这条会话里立刻生效，
  // 而不是等 worktree 快照更新（它永远不会更新）。
  root = (await worktreeMainRoot(root).catch(() => null)) ?? root
  const cfg = await readJson(configPath(root), null)
  // 全局作用域没有「项目授权」这回事：它一存在就是启用状态，
  // 否则全局记忆/提示词会被项目的 enabled:false 语义误伤。
  if (isGlobalScope(root)) return { ...DEFAULT_CONFIG, ...(cfg ?? {}), enabled: cfg?.enabled !== false }
  // 分层合并：DEFAULT ← 全局默认（~/.dsh/powerdsh/config.json）← 项目覆盖。
  // 全局层只认 DEFAULT_CONFIG 里已有的键、类型对得上的值；deny 名单里的键是
  // 每个仓库自己的事实，不随全局下发。
  const globalRaw = await readJson(configPath(GLOBAL_SCOPE), null)
  const inherited = {}
  for (const [key, value] of Object.entries(globalRaw ?? {})) {
    if (GLOBAL_CONFIG_DENY.includes(key)) continue
    if (!(key in DEFAULT_CONFIG)) continue
    if (typeof value !== typeof DEFAULT_CONFIG[key]) continue
    inherited[key] = value
  }
  return { ...DEFAULT_CONFIG, ...inherited, ...projectOverrides(cfg) }
}

export async function loadState(root) {
  return (
    (await readJson(statePath(root), null)) ?? {
      activeTask: null,
      taskSeq: 0,
      lastCommit: null,
      warnings: [],
    }
  )
}

export async function saveState(root, state) {
  await writeJson(statePath(root), state)
  return state
}

export const PROJECT_STUB = (title) => `# ${title}

> PowerDSH 维护的项目文档。人写目标与背景；PowerDSH 在每个任务结束时追加"任务记录"。
> 说明文档见同目录 \`README.md\`。

## 目标

（待填写）

## 当前状态

- 尚未开始任何任务。

## 任务记录

`

export const README_STUB = (title) => `# ${title}

（这个仓库的说明文档。PowerDSH 在首次授权时创建，可自由改写。）

## 这是什么

## 怎么开始

`
