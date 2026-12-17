# 更新日志

## 未发布

### 工具注入层去重：pdsh 已替代的 DSH 工具不进 systemPrompt

- **为什么需要**：`web_search`/`web_fetch` 原先只有「调用时拒绝 + preset 不挂」两层，模型仍可能在其他 preset 下看到它们的 schema。用户要求：**注入大模型时只注入 pdsh 工具，不注入已被 pdsh 替代的 DSH 原生工具**。
- **注入层正解是 `tools.restrict()`**：宿主的 `ctx.tools.restrict({ allow/deny })` 作用在** agent 作用域**（`agent.ctx`），让被禁工具的 schema 直接从 `systemPrompt` 的注入描述里消失——不是调用时才拒。工具服务明确禁止 context-global 的 restrict（会遮掉所有 agent），所以必须挂在 `agent/created` 里用 `agent.ctx.effect(...)` 绑定该 agent 生命周期。
- **用 `deny` 而非 `allow` 白名单**：`restrict` 的 `allow`/`deny` 名字必须是「全局/祖先已注册」的工具名，`allow` 写漏/版本变动即抛错；`deny` 对未知名字不抛错，新增 pdsh 工具不会误伤，切 preset 带回工具也无妨。单一清单 `PDSH_REPLACED_HOST_TOOLS`（当前 `web_search`/`web_fetch`）同时驱动**注入层 restrict**与**执行层 `guardDecision`**，两道闸不再各写一份。
- **范围只列完全等价替代**：`web_search`/`web_fetch` → `pdsh_search`/`pdsh_fetch`。`read`/`write`/`glob`/`grep`/`todo`/`subagent`/`ask_user_question`/`skill`/`present` 等**无 pdsh 等价物**，不进此列（砍掉会废掉编排、提问、技能加载与交付链路）。
- **测试**：`test/wiring.test.mjs` 给 fakeHost 的 `agent.ctx` 补 `tools.restrict` 记录，新增断言「`agent/created` 触发一次 agent 作用域 restrict、deny 为 `web_search`/`web_fetch`、用 deny 而非 allow」。全量 877 pass / 0 fail。
- **生效条件**：`host/surface.js` 改动在宿主 HMR 根内或需重启宿主；新会话生效（已开会话的注入段是旧的，需重开或重启）。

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
