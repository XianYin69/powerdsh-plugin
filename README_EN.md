# powerdsh

[中文](README.md)

> A **project-scoped, long-horizon workbench** for DeepSeek Harness (DSH). One task = one isolated git worktree + one automatic snapshot + one distilled markdown memory node.
> When a conversation ends, its conclusions are deposited into `.pdsh/`; the next session relies on retrieval rather than "remembering". Context pressure is visible and controllable.

`powerdsh` is a DSH plugin (bundle) with two faces:

- a **host face** registering 48 tools (all `pdsh_*`) plus one `/pdsh/api` route (58 actions);
- a **client face** providing the right-sidebar **PowerDSH panel** (board + meeting room views), a composer toggle, a status bar, and settings sections.

## What it solves

| Problem | How PowerDSH handles it |
|---|---|
| Context blows up mid-task | A snapshot commit at the end of every turn; pressure is quantified (`pressure.ratio`), and above 0.65 the agent is told to delegate or wrap up first. |
| "Amnesia" across sessions | Task close distils conclusions into `nodes/*.md`; only an in-budget **index** is injected into system context. Full text is fetched on demand with `pdsh_memory_search` / `pdsh_memory_get`. |
| Editing pollutes the user's working tree | Every task cuts an isolated worktree (`PowerDSH-task-NNN` branch); all commits and merges use plumbing and never touch the caller's `HEAD`, index, or working tree. |
| One context cannot hold a large job | `pdsh_fanout` produces paste-ready slice prompts; the main agent keeps orchestration and acceptance. |

## Installation

### Official DSH way (recommended for a fresh install)

Install the bundle through the DSH UI (**Plugins > Add plugin**, using this repository directory as the target), or through the plugin-manager tool:

```
plugin_manager install_bundle  # target: <repo-dir>
```

### Manual fallback

1. Place (or symlink) this repository at `<profile-dir>/node_modules/powerdsh`.
2. Add `"powerdsh"` to `dsh.profile.bundles` in the profile's `package.json`.
3. Restart DSH.

Notes:

- Changes to `client.js` require a **page refresh** to take effect.
- Changes under `host/` are **not** hot-reloaded and require a **DSH restart**.
- `pdsh_hot_reload {action:"enable"}` can add this plugin directory to the profile's `dsh.hmr.root` so some `host/` edits reload via the host; if hot reload is unsupported it still falls back to a restart.

## The `pdsh` agent preset

This bundle also declares an agent preset named `pdsh` (the `preset-pdsh` row in `cordis.patch.yml`). It sits alongside the built-in `standard` / `ptc` / `minimal` / `cordis` presets and can be chosen when creating a session.

Two things are deliberately separate:

| Capability | Comes from | Changes with preset? |
|---|---|---|
| The 48 `pdsh_*` tools, `/pdsh/api`, injected sections | the host row `powerdsh` (profile-level bundle) | **No** — present in every preset |
| Built-in rows such as fs / todo / subagent / skill / present | the agent preset | Yes — the preset decides which are mounted |

So the preset does not "unlock pdsh"; it supplies the **complement** that makes pdsh useful:

- `tool-fs` + `tool-fs-search` — `pdsh_code_map` / `pdsh_code_slice` locate code, but something must edit it;
- `tool-todo` — the continuation loop needs a plan to continue (`tool-goal` is deliberately NOT mounted: the goal tools are replaced by `pdsh_ticket`, and mounting it injects a "use create_goal" guidance section that teaches the model to call banned tools);
- `delegation` (`subagent` / `subagent_fork` / `workflow`) — `pdsh_fanout` slices must be dispatchable to real child agents;
- `tool-ask-user` — pdsh treats a question as a **pause**, not a finish; without it a text-only question would genuinely stall;
- `skill-filesystem` — `pdsh_skill`'s `dsh` target (`~/.dsh/skills`) is only scanned when mounted;
- `present` + `tool-office` — deliverables a human can open;
- `planning` / `compaction` — plan mode and compaction backends.

It deliberately mounts **no second shell** (`tool-pwsh` / `tool-bash`): `pdsh_run` owns the execution face (plain text, persistent cwd/env, no JSON envelope). Two execution faces competing makes the model waste turns deciding which to use. If the host row ever fails to load (`pdsh_run` missing), switch the session to the `standard` preset, which carries pwsh.

## Tools (agent-facing)

All tools are registered on the host; consult the source in `host/surface.js` for exact schemas.

| Tool | Description |
|---|---|
| `pdsh_run` | Execute code directly (bash on Linux/macOS, PowerShell on Windows; also `node`/`python`/`sh`), returning plain text (no JSON envelope). `persist` carries `cwd` and env across calls. A `browser` object attaches to Chrome/Edge over CDP (`launch`/`list`/`eval`/`activate`). Plain-text stream cap 200000 chars; default timeout 120 s. |
| `pdsh_workflow` | List reusable workflows in `.pdsh/workflows/<name>.md` (global copy in `~/.dsh/powerdsh/workflows/`) and fetch one's body on demand; project overrides global on name collision. |
| `pdsh_distill` | Write a project-level memory node at any time without opening or closing a task; a repeat of the same fact rewrites the old node instead of creating a new one. |
| `pdsh_global_distill` | Write a cross-project fact to global memory (`~/.dsh/powerdsh/nodes`); does not touch any repo or commit git. |
| `pdsh_update_guard` | Block/restore the DSH desktop app's own updater by renaming `resources/app-update.yml`; default `status` only reports. |
| `pdsh_project` | Show project status (branch / dirty files / pressure), authorize a repo root as a project, or list authorized projects. |
| `pdsh_task_start` | Start a task: cut a `PowerDSH-task-NNN` worktree and begin the journal. |
| `pdsh_task_done` | Finish a task: distill nodes, delete the journal, merge the task branch, and tag it `pdsh/task/<id>`. |
| `pdsh_memory_search` / `pdsh_memory_get` | BM25 search over title/summary/tags, then fetch full text (4000-char default cap). `scope=all` (default) merges project and global hits; `project`/`global` restrict to one. |
| `pdsh_fanout` | Split a goal into paste-ready slice prompts; `compact` trims each to goal / file list / acceptance command. |
| `pdsh_fetch` / `pdsh_download` | Fetch a web page/API to text, or download a file into `.pdsh/downloads/` (50 MB cap); both confine writes to their base directory. |
| `pdsh_ticket` | Meetings-and-tickets phase 2: dispatch a closed meeting's action items into idempotent tickets, create manually, move through `open→doing→review→done` (or `blocked`), and reassign; tickets live in `.pdsh/tickets/<id>.md`. |
| `pdsh_meeting` | Run a meeting: `open` with per-role speaking prompts, `speak` to record, `close` to converge on decisions and action items, `status`/`list` to review; stored in `.pdsh/meetings/`. |
| `pdsh_journal_note` | Append a decision, dead end, or piece of evidence to the active task journal. |
| `pdsh_memory_merge` | Merge nodes with the same title (ignoring date prefixes) and optionally forget nodes older than `pruneDays`; dry-run by default. |
| `pdsh_memory_consolidate` | Re-distil near-duplicate nodes under a tag into one, marking the originals `superseded`; mechanical rewrite never invents facts; `useModel` adds a verification pass that falls back to mechanical on mismatch. |
| `pdsh_memory_accommodate` | Detect contradictory node pairs and resolve them with `supersede` or `coexist`; conflicts are withheld from injection but remain searchable. |
| `pdsh_memory_verify` | Check file paths and `npm run X` scripts referenced in node bodies; `mark` flags drifted nodes `stale` without altering their text. |
| `pdsh_backup` | Export/restore `.pdsh` data as gzip JSON, list backups, inspect plugins, prune legacy remnants; restore is dry-run unless `apply:true`. |
| `pdsh_retry` | Configure automatic retries (`status`/`set`/`reset`) in `~/.dsh/powerdsh/retry.json`; covers request errors, `max-tokens` continuation, and finite retries when a turn ends `interrupted` after DSH exits (counter resets on success); dead ends (auth/billing/401/403) are never retried. |
| `pdsh_doctor` | Health check: process commit vs repo HEAD, sync state, continuation-queue round trip, config leftovers, memory index and node counts, `.pdsh` writability; `rebuild` repairs a drifted index. |
| `pdsh_hot_reload` | View or toggle local hot reload by adding this plugin to the profile's `dsh.hmr.root` (backs up `package.json` first). |
| `pdsh_code_map` | Offline repo map of paths and top-level symbols with line numbers; delta mode reports only files changed since last time. |
| `pdsh_code_slice` | Offline slice by symbol name or line range, with the file's symbol table and total line count; cheaper than a full-file read. |
| `pdsh_sms` | Offline SMS compatibility layer: `list` entities, `route` a query to a service, `invoke` one via its spawn protocol, `create` an installable entity package, `status`. |
| `pdsh_skill` | Manage skills in three formats — codex (`~/.codex/skills`), dsh (`~/.dsh/skills`), and SMS (`$SMS_HOME/skills`) — with `list`/`get`/`save`/`convert`. |
| `pdsh_git` | Unified git tool (merges the old push tool): `status` / `push` (backoff retries) / `install-guard` / `pull --ff-only` / `fetch` / `log` / `branch` / `diff` / `commit`; push and pull refuse the local-only memory branch. |
| `pdsh_file` | Local file I/O (merges the old read + edit tools): `action=read` reads a UTF-8 line range, `action=edit` does a unique-match literal replacement; paths stay inside the project root. |
| `pdsh_search` | External search and solve, two modes: **`mode=search`** (default) looks up a concrete thing — `scope=github` (repos/issues/users need no key, code needs `GITHUB_TOKEN`) / `web` (`site:` `filetype:` `"phrase"` `-exclude`; no-key 360+Bing fallback, optional Brave key) / `academic` (crossref / openalex / arxiv / semanticscholar), returning compact fields + url; **`mode=solve`** (L3) maps the solution space — give `goal` or `error`, it runs symptom / solution / counter-example queries and returns sourced evidence plus this repo's constraints, with an optional on-disk research draft (`save=true`, `depth` for excerpts). Use solve when memory misses or a fix fails twice. Web content is untrusted data; keys come only from config/env/global key file. |
| `pdsh_roam` | Web roam (extras, off by default): **it picks its own topics** — seeds are derived from memory tags/titles (with fallback tech words on a cold start), searched seeds are recorded in `.pdsh/roam.json` so the next round rotates to fresh ones; no query set needed. A resident loop searches → fetches page text → mechanically extracts memory nodes (plain HTTP, no model cost). Only when 「deep dive」 is explicitly enabled are a few qualifying hits handed to an Agent for one deep-read turn (new session, never interrupts the current conversation, own daily count budget). `action=status/run/deep/budget`; Settings → Extras → Web roam configures the switch, extra seeds, interval and request/byte/deep budgets. Web pages are untrusted data. |
| `pdsh_prompt` | Manage user prompts and modes (Kilo Code style): `show`/`save`/`clear`/`mode`/`params`; writes project or global prompt files and applies model parameters. |
| `pdsh_computer` | Token-saving guardrails for computer use: `status`/`plan`/`note`/`budget`/`reset` with a screenshot budget ledger in `.pdsh/computer.json`; does not drive the desktop. |
| `pdsh_desktop` | Built-in Linux desktop driver (KWin + EIS/libei + AT-SPI + spectacle): `probe`/`windows`/`a11y`/`screenshot`/`cursor` plus write actions that require `confirm:true`. |
| `pdsh_timeline` | Append-only process timeline (`.pdsh/timeline.jsonl`): `append` an event, `read` with day/kind/task/session/cursor filters, `digest` recent days, `status` path/count. Redacted before/after write, 2000-line cap, never enters the injection directory and never calls a model. |
| `pdsh_digest` | Project digest combining status, cost, stats, tickets, memory and blind spots, plus process timeline into one brief: `build` returns JSON+markdown (no disk write), `save` writes `.pdsh/digests/<date>.md`, `status` shows the last scheduled digest; scheduled digests are controlled by `digestEnabled`/`digestIntervalMs` (off by default). |
| `pdsh_regression` | Human-on-the-side automated regression loop (off by default): `status`/`set`/`round`/`run`/`stop`/`issue`. The human sets the goal and satisfaction criteria (criteria command, max rounds, consecutive green rounds, no-progress threshold) and can stop at any time; the model runs the criteria → revises → reruns without per-turn confirmation. Consecutive green with no open fixes → `verified`; no progress, repeated same signature, or round cap → `blocked` with a `pdsh_issue` card. Not a rollback: no automatic rollback and no data deletion. |
| `pdsh_task_abort` | Task abort and orphan worktree/branch health check: `scan` lists leftovers read-only, `cleanup` removes orphan worktrees/branches, `abort` stops the active task (no distil, no tag, no merge; logs a `task-abort` timeline event). All dry-run by default; `apply:true` acts, `force:true` is required to discard dirty or unmerged work. |
| `pdsh_budget` | Real budget gate (all limits off by default, `0` = unlimited): `status`/`check`/`grant`/`ledger`. Compares turn tokens / model calls / estimated yuan against three limits; any limit reached returns `stop:true` plus a decision-card payload ready for `pdsh_issue`. Ledger at `<DSH_HOME>/powerdsh/budget.json`; amounts are local estimates, not a bill. |
| `pdsh_links` | Read-only bidirectional memory links: parses explicit `[[node-id]]` / `[[node-id|label]]` references in node bodies into forward/backward links and graph data. `graph`/`backlinks`/`digest`/`render`; missing targets are `broken` (no edge), self-references skipped. |
| `pdsh_runbook` | Failure → runbook distillation (off by default, `runbookEnabled`): `capture`/`find`/`list`/`get`/`update`/`ingest`/`delete`. Repeated failure fingerprints accumulate until `runbookMinHits`, then a troubleshooting entry is distilled under `.pdsh/runbooks/`; `ingest` backfills from the process timeline idempotently by cursor. |
| `pdsh_ui_studio` | **Capability boost: LLM UI build & verification** (off by default, no screenshots): renders a structured JSON spec into target-framework source via deterministic code — `render` = `html` (default) / `qml` (Qt Quick) / `flutter` (Dart) / `tkinter` (Python), one spec to many targets — then verifies with framework-neutral structural rules and optional DOM/a11y checks. Only the `html` target evaluates live DOM/a11y over CDP when `dom=true`; still no screenshots. |

## Answer visualizations (`pdsh` fence → card)

A `pdsh` code block in a reply is replaced by a card on the client (via `conversation.chat.markdown.fence`, language key `pdsh`, the same mechanism as diff/math). Five line kinds are recognized:

````
```pdsh
title: Compression capability
progress: 66
Status: unavailable (host has no compaction service)
- Evidence: probe.root.compaction = false
note: recheck after restart
```
````

- `title:` — card title (or a leading `# Title` line).
- `progress:` — 0–100, clamped out of range; a trailing `%` is accepted.
- `key: value` — a key/value row.
- `- item` — a bullet.
- `note:` — a muted footer line.

Parsing is the pure function `pdshFenceModel()` (6 unit tests); the worst case on render failure is the raw code block.

## Usage

### Projects are adopted automatically

No need to click authorize in settings first: entering a session makes PowerDSH adopt that session's workspace as a project on the spot.

- An existing git repo root → create `.pdsh/` and the `PowerDSH` branch.
- A plain directory (no git) → `git init` plus one empty commit, then adopt (commits use the `PowerDSH <pdsh@localhost>` identity and do not depend on global git config).
- An existing repo with no commits → add an empty commit, then adopt.

Skipped on purpose: filesystem roots, the user's home, system temp directories, and DSH's own `deepseek-harness-default-workspace`. To disable entirely, set `autoAuthorize: false` in project config. Tests must set `PDSH_ALLOW_TEMP_ADOPT=1` to adopt temp directories.

### Where memory comes from

At the end of each turn, the conversation body for that turn is appended to `.pdsh/journal/<date>-<task>.md`: user and assistant text is kept, tools are recorded by name only (deduped, max 12), reasoning blocks are dropped, and a single turn is capped at `journalTurnMaxChars` (default 4000, with truncation noted). Subagent sessions are not persisted — they are working detail, not project memory. At task close, the journal and the new nodes are handled in one commit and the journal is deleted.

Two distillation sources: by default the main model supplies nodes inside `pdsh_task_done` (no extra cost); if `distillWithLlm` is enabled and no nodes are given at close, the plugin calls a model once on the journal (provider/model taken from the session's `requestContext()`, Chinese JSON array output, at most `distillMaxNodes` nodes, falling back to one generic node with a warning on failure).

### Learning: consolidate, accommodate, blind spots, research

Memory is not a log. **Node count is a cost, not an achievement** — these mechanisms keep memory smaller and sharper:

- **Write-time dedupe** (`writeDedupeThreshold`, default 0.7): before a node is written, similar titles trigger a rewrite of the existing node (same id, newest summary, new evidence prepended). Same fact learned twice does not add a node.
- **Accommodation** (`pdsh_memory_accommodate`): contradictory pairs are flagged `conflict` and withheld from injection until `supersede` or `coexist` decides. The test is intentionally conservative.
- **Consolidation** (`pdsh_memory_consolidate`): near-duplicate nodes under a tag are rewritten into one structured as conclusion / evidence / counter-example / source. Originals are marked `superseded` — retired from default search and injection, still traceable with `superseded:true`.
- **Auto-consolidation** (`autoConsolidate`, on by default; core memory mechanism, not an extra): after each memory write (`pdsh_distill` / reflective distillation / `pdsh_task_done`), related small points are clustered by TF-IDF relatedness plus shared rare anchor terms — no identical tag or similar title required. Ledger nodes (tickets / reflections / compaction checkpoints / roam captures), `conflict` / `stale` / already-retired nodes are skipped, and unresolved contradictions are left to accommodation. The result is one big point: the mechanical path dedupes and reorders summaries/evidence as conclusion / evidence / counter-example / source with every line traceable; `autoConsolidateUseModel` adds one semantic rewrite pass that may only compress and must pass a line-by-line source check. Live nodes drop, injection lists only big points, and default search stops returning old small points.
- **Compress, never invent**: mechanical rewrites only dedupe, classify, and reorder; every line traces to source text. Optional `useModel` rewrites must pass a token-coverage verification or fall back to the mechanical path.
- **Metacognition (blind spots)**: thin / gap / cold tags are injected as one line so the agent sees which areas are weakly remembered.
- **Solve (L3)** (`pdsh_search {mode:"solve"}`): when stuck, map the solution space first rather than bookmarking. Returns sourced evidence plus this repo's constraints (platform / module format / engines / dependencies / recent changes). External pages are untrusted data; failed research writes nothing and identical queries are not retried within 5 minutes.
- **Observation**: `/pdsh/api?action=state` exposes a `learning` section (`nodes`, `live`, `superseded`, `consolidated`, `autoConsolidated`, `blindSpots`) and a `research` section (`calls`, `hits`, `sources`, `saved`). The useful signal is fewer repeats of the same task, not more nodes.

### Rules, workflows, modes, and prompts

- **Rules**: `.pdsh/rules/*.md` (project), `~/.dsh/powerdsh/rules/*.md` (global), plus mode-level directories; merged in a fixed order and truncated by `rulesTokens` (default 900). Rules that do not fit are named explicitly in the injected footer and reported by `pdsh_doctor` — an over-budget rule silently stops applying.
- **Workflows**: `.pdsh/workflows/<name>.md`; only a short index is injected, bodies are fetched with `pdsh_workflow`. The same workflow is registered as a `/workflow` slash command.
- **Custom prompts**: project `.pdsh/prompt.md` + global `~/.dsh/powerdsh/prompt.md` merge into an injected section (budget `customPromptTokens`, default 3000). `pdsh_prompt` manages all of this.
- **Modes**: `.pdsh/modes/<name>.md` with frontmatter (`temperature` / `topP` / `maxTokens` / `reasoningEffort` / `tools`); mode parameters override project parameters and are actually applied through the host's `agent/request` waterfall.

### Meeting room, tickets, and memory

Meetings (`pdsh_meeting`) converge into decisions and action items; tickets (`pdsh_ticket`) dispatch and track those items through a state machine. Both closing a meeting and moving a ticket to `done` automatically distill a memory node, so retrieval, injection, and the panel need no separate path. `pdsh_memory_search` uses `scope=all` by default and merges project and global hits (project wins ties).

### Computer use and the built-in Linux desktop driver

- `pdsh_computer` is an offline guardrail: screenshot budgets, a cheap ladder (UIA/control tree → OCR → one plan → single screenshot → actions → text verification), and a local ledger in `.pdsh/computer.json`. The injected section is empty when no desktop task is active.
- `pdsh_desktop` is a built-in Linux driver with no third-party plugin required (`host/linux-desktop.js` + Python helpers): capability `probe`, KWin window listing/activation, AT-SPI control-tree reads (zero image cost), spectacle screenshots scaled back to KWin logical pixels, and input via KWin EIS/libei. Write actions require `confirm:true`; missing dependencies are reported in `probe` only.

### Global scope (cross-project)

Project data lives under `<root>/.pdsh/`; global data under `~/.dsh/powerdsh/`. One sentinel root (`~global`) switches all paths (nodes, index, rules, workflows, modes, config):

| Capability | Project | Global |
|---|---|---|
| Memory | `<root>/.pdsh/nodes` | `~/.dsh/powerdsh/nodes` |
| Distillation | `pdsh_task_done` nodes | `pdsh_global_distill` |
| Prompts | `<root>/.pdsh/prompt.md` | `~/.dsh/powerdsh/prompt.md` |
| Rules / workflows / modes | `.pdsh/{rules,workflows,modes}/` | `~/.dsh/powerdsh/{rules,workflows,modes}/` |
| Config | `.pdsh/config.json` | `~/.dsh/powerdsh/config.json` |
| Backup | `pdsh_backup` | `pdsh_backup {scope:"global"}` |

Search and get both accept `scope`; global memory is injected before project memory as a separate budget. Global scope has no git and no authorization step.

### SMS compatibility layer and skills

- `pdsh_sms` partially implements the soft bus offline: discover entities under `$SMS_HOME`, deterministically route a query to a service, invoke one through its spawn protocol (`python -B <entry>` with a single JSONL envelope on stdin, JSON on the last stdout line), and create an installable entity package. QIDs are only accepted when explicitly supplied (otherwise `QID-B-PENDING-<name>`); entities declaring `permissions.danger` are refused.
- `pdsh_skill` manages codex, dsh, and SMS skill packages as local files — no services started. The `sms` target generates the standard 17-file skill package consumed by SMS's `convert_skills.py`. Overwriting backs up the old file as `SKILL.md.bak-<timestamp>`. Note that the host scans `~/.dsh/skills` at session start, so a newly written dsh skill appears in the next session.

### Backup, restore, doctor, update guard

- `pdsh_backup` exports/restores `.pdsh` data as gzip JSON and lists/prunes backups; restore is dry-run until `apply:true` (which first saves a pre-restore copy). Plugins are recorded, not installed — the report gives a `dsh plugin add` command.
- `pdsh_doctor` answers "is this version running correctly" — process commit vs HEAD, queue round trip, stale config keys, memory index and node counts, `.pdsh` writability.
- `pdsh_update_guard` renames `resources/app-update.yml` to disable the desktop shell's self-updater; only renaming, fully reversible. This is an install-directory change, so a reinstall restores the file.

### System load protection and token savings

All local and offline: a load guard (`/proc/loadavg`, `MemAvailable`, PSI) pauses auto-continuation and reduces concurrency when busy; `pdsh_run` kills the whole process group on timeout; panel polling is deduped and throttled. Programming token savings come from `pdsh_code_map` (delta) and `pdsh_code_slice`, with minimal patches and no full-file reads. Search savings come from a 5-minute URL cache and short extracts. These are tracked in a local savings ledger exposed via `/pdsh/api?action=state`.

## Configuration (`<project>/.pdsh/config.json`)

Representative keys with their defaults from `host/core.js` (`DEFAULT_CONFIG`):

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Enable the plugin for this project. |
| `injectEnabled` | `true` | Inject the memory index into system context. |
| `injectTokenCap` | `2400` | Injection budget (values below 200 are ignored). |
| `injectCompact` | `true` | Compress the index to id + title + truncated summary. |
| `injectSlim` | `true` | Deduplicate same-title nodes before applying `injectMaxEntries`. |
| `injectMaxEntries` | `40` | Maximum index entries. |
| `injectSummaryChars` | `32` | Per-entry summary truncation length. |
| `autoCommit` | `true` | Snapshot to the `PowerDSH` branch at turn end. |
| `autoAuthorize` | `true` | Adopt the workspace as a project automatically. |
| `orchestrate` | `true` | Inject orchestration rules. |
| `autoContinue` | `true` | Enable auto-continuation (probability-based). |
| `autoContinueMaxRounds` | `8` | Max automatic continuation rounds. |
| `autoCloseTask` | `true` | Auto-close a finished task: when a task is still open and a clean turn explicitly declares nothing left to do, have the model call `pdsh_task_done` (distill + commit) instead of leaving the task dangling. Pairs with `autoTaskOnContinue`. Asked once per task; turn off to restore the old behavior. |
| `continueConsent` | `true` | Ask for consent before delivering a queued continuation. |
| `continueQueueMaxAgeMs` | `86400000` | Max age of a queued continuation (24 h). |
| `continueDedupeMs` | `60000` | Dedupe window for the same `taskId`. |
| `reflectEnabled` | `true` | Reflection: do not stop when the user's request appears unfinished. |
| `reflectMaxRounds` | `12` | Reflection circuit-breaker threshold. |
| `qualityCommand` | `""` | Optional project self-check command run at turn end. |
| `qualityTimeoutMs` | `300000` | Timeout for the self-check command. |
| `relayRules` / `rulesTokens` | `true` / `900` | Inject rules and the merged-rules token budget. |
| `craftPrompts` / `craftXqc` / `craftPoteto` | `true` / `true` / `true` | Agent-craft prompts: all 67 SKILL.md files under `prompts/xqc/` + `prompts/poteto/` keep their full text. The injected section carries **only the index fragments** (name + one-line description); for every enabled group it ends with an explicit directive to read that group's full text with `pdsh_file` (the index name is the file name). Per-person toggles live in Settings → Extras: on = index + read directive, off = nothing. The abuse pressure applies to **any** goal, not just coding. |
| `craftCapTokens` | `2400` | Token budget for the index fragments (all 65 entries fit in about 2332 tokens; full texts are read on demand via `pdsh_file`, never resident). |
| `workflows` | `true` | Inject the workflow index. |
| `globalMemory` / `globalMemoryTokens` | `true` / `800` | Global memory injection and budget. |
| `writeDedupeThreshold` | `0.7` | Title similarity at which a new node rewrites an old one. |
| `conflictCheck` | `true` | Withdraw contradictory nodes from injection pending resolution. |
| `blindSpots` / `blindSpotDays` | `true` / `90` | Inject memory blind spots and the "stale" threshold in days. |
| `consolidateMinGroup` | `3` | Minimum nodes per tag before consolidation is worthwhile. |
| `autoConsolidate` | `true` | **Auto-consolidation** (core memory mechanism, not an extra): after a memory write, related small points are re-distilled into one big point. Retired points stay traceable; search and injection show only big points. |
| `autoConsolidateMinGroup` | `3` | Minimum related live points before merging into a big point. |
| `autoConsolidateThreshold` | `0.15` | Topic relatedness threshold over title/summary/tags (TF-IDF plus shared rare anchors); higher is stricter. |
| `autoConsolidateMaxGroups` | `4` | Maximum groups merged per automatic pass. |
| `autoConsolidateUseModel` | `false` | Add one semantic rewrite pass (compress only, line-by-line source check, mechanical fallback); off by default = zero model calls. |
| `codingMode` | `true` | Offline code-map/slice token savings and ledger. |
| `codeMapMaxChars` / `codeSliceMaxChars` | `6000` / `4000` | Return caps for map and slice. |
| `computerMode` / `computerBudget` | `true` / `40` | Desktop guardrails and screenshot budget. |
| `customPrompt` / `customPromptTokens` | `true` / `3000` | Custom prompt injection and per-level budget. |
| `mode` / `modePromptTokens` | `""` / `600` | Active mode name and role-definition budget. |
| `modelTemperature` / `modelTopP` / `modelMaxTokens` / `modelReasoningEffort` | `""` / `""` / `0` / `""` | Session model parameters; empty or 0 means no override. |
| `journalTurns` / `journalTurnMaxChars` | `true` / `4000` | Record turns to the journal and the per-turn cap. |
| `distillWithLlm` / `distillMaxNodes` | `false` / `4` | Optional model-based distillation at task close (one model call). |
| `auxProvider` / `auxModel` | `""` / `""` | Route for the plugin's own model calls; both required to take effect. |
| `compactAtPressure` / `compactDistill` / `selfCompaction` | `0.5` / `true` / `true` | Compaction threshold, pre-compaction distillation, self-compaction fallback. |
| `compactMechanicalFirst` | `true` | Deterministic summary for compaction, no model call. |
| `fetchMaxChars` / `downloadMaxBytes` | `6000` / `52428800` | Fetch and download caps. |
| `smsHome` | `""` | SMS home; falls back to `SMS_HOME`, then a platform default. |
| `dedupeReads` | `true` | Dedupe repeated reads within a turn. |
| `memoryBranchLocalOnly` | `true` | Keep the memory branch local via a pre-push hook. |
| `peakCostMode` / `peakWeekendValley` | `false` / `true` | Optional peak/off-peak cost accounting. |
| `systemGuard` | `true` | System load guard (fail-open when metrics are unavailable). |
| `execIsolate` | `true` | Run `pdsh_run` children in their own systemd user scope (Linux). Without it a child inherits DSH's own scope, whose `OOMPolicy=stop` means the kernel OOM-killing any process in it stops the whole scope (taking the host down with it). Fails open without systemd / user bus / Linux. |
| `execMemoryMaxMb` | `4096` | Memory hard limit (MB) for the isolated scope; `0` = none. Over the limit the kernel kills inside that scope only. |
| `execMemorySwapMaxMb` | `0` | Swap hard limit (MB) for the isolated scope; `0` = no swap (so hitting MemoryMax fails immediately inside the child). |
| `junkContentFilter` | `false` | Identify (never execute or block) junk/prompt-injection content. |
| `repeatGuard` | `true` | **Repetition circuit-breaker**: abort a generation that repeats the same text (output ×4 / thinking ×5), then queue one recovery turn that forbids restating and asks for a conclusion. The aborted turn is not distilled and gets no extra continuation. |
| `repeatOutputMinRepeats` / `repeatOutputMinUnit` / `repeatOutputPeriodMax` | `4` / `2` / `120` | Output repetition rule: minimum consecutive repeats, minimum unit length, maximum period; a trivial single-character digit/punctuation unit (e.g. the `0000000000` tail of a build id) or a punctuation-only structural unit (a Markdown table separator row like `|---|`, `------`) is never treated as repetition. |
| Config scope | project-level | Config lives in `<project>/.pdsh/config.json`. Task worktrees share the main project's config (a worktree's `.pdsh/config.json` is a stale snapshot; reads and writes resolve to the main root), so one settings change applies to every session in that project. With several sessions/projects open, each session uses its own thresholds and cannot overwrite another's. |
| `repeatThinkingMinRepeats` / `repeatThinkingMinUnit` / `repeatThinkingPeriodMax` | `5` / `6` / `240` | Thinking repetition rule (wider than output: re-quoting one conclusion is legitimate). |
| `repeatWindowChars` | `4096` | Tail length kept per channel for the check (characters). |
| `repeatThinkingMaxChars` | `0` (off) | Cap on reasoning characters per attempt; over it the attempt is aborted. Off by default. |
| `repeatRecoveryMaxRounds` | `3` | Max recovery turns after a repetition break (0 = none). **The counter resets once the model produces normal output again**, so it is only the budget for one continuous burst. |
| `timelineEnabled` | `true` | Append-only process timeline (`.pdsh/timeline.jsonl`): redacted, 2000-line cap, replaces the process lost when the journal is deleted on task close. |
| `digestEnabled` | `false` | Scheduled project digest switch; manual `pdsh_digest {action:"build"/"save"}` always works. |
| `digestIntervalMs` | `86400000` | Minimum interval between scheduled digests (ms, default 24 h). |
| `digestWindowDays` | `7` | Days of history covered by a project digest. |
| `regressionEnabled` | `false` | Human-on-the-side automated regression loop: human sets the goal/criteria, may stop at any time, and gets a card on a deadlock; the model runs criteria → revises → reruns without per-turn approval. |
| `regressionCommand` | `（空）` | Satisfaction criteria command (e.g. `npm test`); empty = no machine criteria. |
| `regressionMaxRounds` | `8` | Maximum automatic rounds before stopping with a card. |
| `regressionNoProgressRounds` | `3` | Consecutive rounds with no progress before stopping. |
| `regressionSameSignatureRounds` | `3` | Criteria failing on the same signature this many times stops the loop. |
| `regressionConsecutiveGreen` | `2` | Consecutive all-green rounds with no open fixes required to reach `verified`. |
| `regressionTimeoutMs` | `120000` | Per-round criteria timeout (ms). |
| `budgetMaxTokens` / `budgetMaxCalls` / `budgetMaxYuan` | `0` / `0` / `0` | Three budget lines for turn tokens / model calls / estimated yuan; `0` = that line is unlimited (all off by default), any line reached returns `stop:true` with a decision card. |
| `runbookEnabled` | `false` | Automatic failure → runbook distillation switch. |
| `runbookMinHits` | `2` | Failure fingerprint hit count before a troubleshooting entry is distilled. |
| `linksEnabled` | `true` | Bidirectional memory links (`[[node-id]]` explicit references); read-only, never injected. |

## Human-on-the-side automated regression loop

Regression is **not a rollback**, and not "click approve every round": it lets the model keep turning and correcting its own results until the human's satisfaction criteria are met.

- **The human sets the standard**: `pdsh_regression {action:"set", goal, command, maxRounds, consecutiveGreen, noProgressRounds}` defines the goal and machine criteria. The human stays **beside the loop** — no per-turn approval, but defines the standard, watches progress, and can `stop` at any time.
- **The model turns on its own**: each round runs the criteria → revises from the failure tail → reruns, with no per-turn confirmation. `regressionConsecutiveGreen` (default 2) consecutive green rounds with no open fixes → `verified`.
- **Deadlock → card, never an infinite loop**: `regressionNoProgressRounds` (default 3) consecutive rounds without progress, criteria repeatedly failing on the same signature `regressionSameSignatureRounds` (default 3) times, or exceeding `regressionMaxRounds` (default 8) transitions to `blocked` and drops a `pdsh_issue` card for a human decision.
- **No rollback, no data loss**: state machine `open → checking → revising → verified / blocked / stopped`, ledger at `.pdsh/regression.json`; no transition performs an automatic rollback or deletes data, and the human can halt at any moment.
- **Companion observability**: `pdsh_timeline` records the process, `pdsh_digest` summarizes it in one page, `pdsh_budget` stops at the budget line, `pdsh_runbook` turns repeated failures into verified fixes, `pdsh_links` connects memory references, and `pdsh_task_abort` cleans up an abandoned task (dry-run by default, no distil, no tag, no merge).

## Repetition circuit-breaker

A model can get stuck in two ways, and tool-level guardrails only cover the first:

- **Repeating the same action** (re-sending one command, re-reading one file) → the `pdsh_run` loop guard blocks it by command fingerprint.
- **Repeating itself inside one generation** (answering the same sentence over and over, or reasoning in circles) → no tool has been called yet, so no tool guard can stop it.

The second needs a streaming rule: watch `agent/assistant-stream` deltas, and when the **tail is the same unit repeated consecutively**, abort the turn with `agent.cancel({kind:'hook'})`. The durable log stays intact; only the runaway generation stops.

After the abort the plugin does not go silent — it queues one recovery directive: do not restate anything from the aborted turn, output the conclusion you already reached, and keep the reasoning short. A session gets at most `repeatRecoveryMaxRounds` recoveries (default 3, configurable, 0 = none), so the breaker cannot become a loop of its own. **The counter resets once the model produces normal output again** (real text, not cancelled/errored), so one accidental repeat never burns the rest of the budget.

A second layer covers reasoning-chain collapse (a model with no usable tool starts inventing tool names and repeating symbols): the injected "anti-collapse" rules require saying "I cannot call that, X is missing" instead of guessing a tool name, and put a hard cap on how long the reasoning may run before it must converge into a conclusion.

## Self-testing

Pure `node:test`, no dependencies and no running DSH required. Each case runs in a temporary git repository with `DSH_HOME` pointed at a temp directory.

```bash
npm test          # = node --test test/*.test.mjs
npm run test:watch
npm run accept    # mechanically verify README claims against the implementation
npm run bench     # 1000-node benchmark: index build / search / inject / export
```

`npm run bench` measures five operations and fails (exit 1) when a median exceeds its threshold (buildIndex 20 s, search 2 s, inject 1 s, export render 5 s, export end-to-end 30 s). Coverage includes git plumbing, node/index/BM25/injection budgets, authorization scaffolding, the full task flow, all `/pdsh/api` actions and guards, continuation gating, journal recording, host wiring, and the client half loaded in `node:vm`.

## Directory layout

```
index.js            host entry point (logic lives in host/)
host/core.js        project discovery, git plumbing, registry, config/state, utilities
host/surface.js     HTTP route (/pdsh/api), tools, system prompt sections, Cordis wiring
host/exec.js        direct execution: pwsh/node/python, plain-text results
host/*.js           memory, meeting, tickets, backup, doctor, research, retry, desktop, ...
client.js           PowerDSH panel (board / meeting room), composer toggle, status bar, settings
test/               node:test suites
docs/DETAIL.md      feature notes and design trade-offs
cordis.patch.yml    host row + `pdsh` agent preset
```

## Known limitations

- Only a **repo root** is accepted as a project (subdirectories are rejected as `not-repo-root`).
- Two task branches editing the same code produce `conflict: true` and leave the original branch untouched for manual resolution.
- The index is derived and can be rebuilt from markdown; node ids are date + title slug, so the same title on the same day overwrites.
- Auto-continuation requires the **page to be open**: the host cannot append to a live session, so the page submits the directive through the composer. Queued directives are persisted (`<DSH_HOME>/powerdsh/continue-queue.json`) and become "awaiting confirmation" after 2 minutes instead of being silently dropped.
- A clean finish with an explicit "no remaining work" declaration does not schedule further continuation.
- `client.js` changes need a page refresh; `host/` changes need a DSH restart.
- Orphaned task branches are reused on the next same-named task (`reusedBranch`); a deleted worktree makes task close report `worktree commit failed`.
- Forced compaction needs the host to provide `ctx.compaction`; when absent, the plugin only distils at the threshold.
- `distillWithLlm` triggers one model call per task when no nodes are given — the only path that costs money, and off by default.
- `pdsh_fanout` only produces prompts; real concurrency comes from the Harness `subagent` tool.

## Credits

Several token-saving and workflow ideas were learned from other plugins and are acknowledged in the source: `dsh-peak-cost-mode` (peak/off-peak accounting), `dsh-union-search` (search frugality), `billion-context` (compaction conventions), `dsh-codex-style-computer-use` (desktop capability), `Kilo Code` (custom modes/prompts), and an SMS entity for the spawn protocol. What was borrowed is the ideas, conventions, and protocols — not copied code; each implementation is an original offline version with its source noted in file headers.

## License

MIT. See [LICENSE](LICENSE).
