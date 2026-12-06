# powerdsh

> 以**项目**为单位的长程工作台：一次任务 = 一个隔离 worktree + 一次自动快照 + 一份蒸馏后的 markdown 记忆。
> 对话结束时把结论沉淀进 `.pdsh/`，下一个会话靠检索而不是靠"记得"，上下文压力可见、可控。

DSH 插件（bundle），双面：主机面给 9 个 `pdsh_*` 工具 + 4 条 HTTP 路由，客户端面给右侧栏看板、输入框开关、状态条和设置页。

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
| `pdsh_fetch {url, save?}` / `pdsh_download {url, filename?}` | 用本机网络抓网页/接口取正文；下载到 `.pdsh/downloads/`（50MB 上限，路径锁在项目内） |
| `pdsh_journal_note {text}` | 往任务流水追加一条（决策/死路/证据） |

### 界面（面向人）

- 右侧栏 **记忆看板**：检索、看节点、编辑保存、重建索引、索引健康检查。
- 输入框左下 **PowerDSH 开关**：只对当前会话生效（`~/.dsh/powerdsh/sessions.json`）。
- 输入框下方 **状态条**：任务/分支/上下文压力条/自动续推轮次。
- **设置 → PowerDSH**：项目根目录、注入开关与上限、子智能体是否注入。

### 配置（`<项目>/.pdsh/config.json`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `injectEnabled` | `true` | 把记忆目录注入系统上下文 |
| `injectTokenCap` | `2400` | 注入预算（低于 200 会被忽略） |
| `injectInSubagents` | `false` | 子智能体也注入（默认不，省 token） |
| `autoCommit` | `true` | 每轮结束快照到 `PowerDSH` |
| `orchestrate` | `true` | 注入编排规则 |
| `autoContinue` | `false` | 自动续推（默认关，见"已知限制"） |
| `autoContinueMaxRounds` | `8` | 自动续推轮次上限 |
| `fetchMaxChars` / `downloadMaxBytes` | 6000 / 50MB | 抓取与下载上限 |

## 自测

纯 `node:test`，无依赖、不需要 DSH 在跑；每个用例在临时 git 仓库里跑，`DSH_HOME` 指向临时目录，**不会碰你真实的项目注册表和会话开关**。

```bash
npm test          # node --test test/
npm run test:watch
```

覆盖：git plumbing（不碰 HEAD/索引）、冲突与已合并判定、节点/索引/BM25/注入预算、授权脚手架、任务全链路（worktree → 提交 → 合并 → 打标 → journal 删除）、`/pdsh/api` 全部动作与守卫（跨源 403、未知动作 404、入参 400/409）。

## 目录

```
index.js           主机入口（全部逻辑在 host/）
host/core.js       项目定位、git plumbing、注册表、配置/状态、工具函数
host/project.js    授权（.pdsh/ + PowerDSH 分支 + 首个快照）、项目状态
host/memory.js     journal、节点、索引重建、BM25 检索、注入文本、任务开始/收尾
host/surface.js    HTTP 路由（/pdsh/api）+ 9 个工具 + 系统提示词 + Cordis 接线
client.js          看板 tab、输入框开关、状态条、设置页、工具卡片
test/              node:test 自测（helpers + core/project/memory/task-flow/surface）
docs/DETAIL.md     功能说明与设计取舍
```

## 已知限制

- 只接受**仓库根**作为项目（子目录会明确拒绝，`not-repo-root`）。
- 两个任务分支改同一处代码时合并会 `conflict: true` 并**保留原分支不动**，需要人工处理。
- 索引是派生物，可随时从 markdown 重建；节点 id = 日期 + 标题 slug，同一天同标题会覆盖。
- 自动续推在主机侧被拒（`cannot append outside a SessionStore`），只能由打开着的页面经 composer 投递，队列 2 分钟过期，所以默认关闭。
- `pdsh_fanout` 只产出提示词，真正的并发由 Harness 的 `subagent` 执行，深浅与模型策略留在框架侧。
