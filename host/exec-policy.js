/**
 * pdsh_run 代码策略：执行前的静态扫描（本地、离线、零模型调用）。
 *
 * 分工要说清楚，否则很容易以为「加了 prompt 就够了」：
 *   - prompt 层管「模型愿意照着做」（可忘、可绕）；
 *   - 这里管「已知的糟糕写法」——命中就拒，并直接给出替代写法。
 *
 * 只有这一层是真护栏。曾试图再加一层「运行期 RSS 轮询熔断」，已放弃：
 * 轮询只能事后发现，快分配器能在 500ms 采样间隔内吃掉数 GB，窗口内伤害已经造成；
 * 而且那套代码本身带过模块级语法错误，导致宿主加载插件失败、pdsh_run 消失。
 * 结论：把力气花在**执行前**识别糟糕写法上，别指望运行期兜底。
 *
 * 判据是「不可逆且几乎必然是错的」，不是「看起来危险」：
 * 宁可放过可疑命令，也不要把 `rm -rf ./dist` 这种日常操作拦下来——
 * 一条误拦就会让模型改用更绕、更难审计的方式干活。
 *
 * 两档：
 *   block —— 灾难级、无正当用途（删根、写盘设备、fork bomb）；
 *   warn  —— 可能是有意的，但要在结果里明写风险（无 WHERE 的 DELETE 等）。
 */

const HARD = 'block'
const SOFT = 'warn'

/** 从命令里切出顶层词，方便按参数判断（不追求完整 shell 解析）。 */
function words(code) {
  return String(code ?? '')
    .split(/\s+/)
    .map((w) => w.replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
}

/** 去掉单/双引号里的内容：`echo ":(){ :|:& };:"` 只是打印，不是 fork bomb。 */
function stripQuoted(text) {
  return String(text ?? '')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
}

/**
 * 把代码按命令分隔符切开，返回每条命令的词数组（去掉 sudo 与路径前缀）。
 *
 * 用途：判断「某条命令的首词」是不是 shutdown/kill 这类，避免 `grep reboot log`
 * 这种把目标词当参数的情况被误拦。管道右侧的首词也会单独成段（`yes | head` 里
 * 的 yes 仍会被识别），这正是我们要的。
 */
function commands(code) {
  return String(code ?? '')
    .split(/[\n;&|]+/)
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      const words = segment.split(/\s+/).filter(Boolean)
      if (words[0] === 'sudo') words.shift()
      if (words[0]) words[0] = words[0].replace(/^.*\//, '')
      return words
    })
    .filter((words) => words.length > 0)
}

const isRm = (w) => w === 'rm' || w.endsWith('/rm')

/** Windows 盘根形状：`C:\`、`C:/`、`\`、`/`（其余盘符也认）。 */
const WINDOWS_ROOT = /^(?:[a-zA-Z]:)?[\\/]$/

/** 一删就没救的目标：根、家、通配全量、当前目录，以及 Windows 盘根。 */
const ROOTY = new Set([
  '/', '/*', '~', '~/', '~/*', '$HOME', '${HOME}', '$HOME/', '*', '.', '..', './*',
  // Windows：盘根形状（git-bash 的 rm 一样致命）；其余盘符由 WINDOWS_ROOT 兜住。
  'C:\\', 'C:/', '\\',
])

/** 灾难级删除：`rm -rf /`、`rm -rf ~`、`rm -rf *`、`rm -rf "$DIR"`（变量为空即删根）。 */
function dangerousRm(code) {
  const list = words(code)
  for (let i = 0; i < list.length; i += 1) {
    const w = list[i]
    if (!isRm(w)) continue
    let recursive = false
    let force = false
    let j = i + 1
    for (; j < list.length; j += 1) {
      const token = list[j]
      if (!token.startsWith('-') || token === '-') break
      if (token === '--no-preserve-root') return `${w} --no-preserve-root`
      if (token === '--recursive') {
        recursive = true
        continue
      }
      if (/^-[a-zA-Z]+$/.test(token)) {
        if (/[rR]/.test(token)) recursive = true
        if (/f/.test(token)) force = true
      }
    }
    const target = list[j]
    if (!target || !recursive || !force) continue
    if (ROOTY.has(target)) return `${w} -rf ${target}`
    // Windows 盘根（`D:\` 这类）：删掉就是整盘，和 `rm -rf /` 等价。
    if (WINDOWS_ROOT.test(target)) return `${w} -rf ${target}`
    // `rm -rf "$DIR"/` 这类：变量未定义时展开成 `/`。
    if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?\/?\*?$/.test(target)) return `${w} -rf ${target}`
  }
  return null
}

/** PowerShell 的 `Remove-Item -Recurse` 作用于盘根：Windows 版的 `rm -rf /`。 */
function winRemoveRoot(code) {
  const list = words(code)
  for (let i = 0; i < list.length; i += 1) {
    if (!/^remove-item$/i.test(list[i])) continue
    const rest = list.slice(i + 1)
    // -Recurse 的参数缩写（-r / -re / -rec …）都认；只认盘根目标，普通目录不拦。
    const recursive = rest.some((w) => /^-(r|re|rec|recu|recur|recurs|recurse)$/i.test(w))
    if (!recursive) continue
    for (const w of rest) {
      if (WINDOWS_ROOT.test(w)) return `Remove-Item -Recurse ${w}`
    }
  }
  return null
}

/** cmd 的 `rd /s /q` 作用于盘根：整盘目录树一次清空。 */
function winRdRoot(code) {
  const list = words(code)
  for (let i = 0; i < list.length; i += 1) {
    if (!/^(rd|rmdir)$/i.test(list[i])) continue
    const rest = list.slice(i + 1)
    if (!rest.some((w) => /^\/s$/i.test(w)) || !rest.some((w) => /^\/q$/i.test(w))) continue
    for (const w of rest) {
      if (WINDOWS_ROOT.test(w)) return `rd /s /q ${w}`
    }
  }
  return null
}

const RULES = [
  {
    id: 'rm-catastrophic',
    level: HARD,
    reason: '删除目标是根目录 / 家目录 / 通配全量，且带 -rf',
    test: ({ code }) => Boolean(dangerousRm(code)),
    hint: '换成具体路径并先 `ls` 确认范围（如 `rm -rf ./dist`）；要清理临时目录就写明绝对路径。',
  },
  {
    id: 'disk-overwrite',
    level: HARD,
    reason: '直接写块设备/格式化（dd of=/dev/*、mkfs、> /dev/sd*）',
    test: ({ code }) =>
      /\bmkfs(\.[a-z0-9]+)?\s/i.test(code) ||
      /\bdd\b[^\n]*\bof=\/dev\/(sd|nvme|hd|vd|mmcblk)/i.test(code) ||
      />\s*\/dev\/(sd|nvme|hd|vd|mmcblk)/i.test(code) ||
      /\bwipefs\s+-a/i.test(code),
    hint: '这类操作不可逆且和当前任务无关。真要分区/格式化请你自己在终端做，并先确认设备名。',
  },
  {
    id: 'fork-bomb',
    level: HARD,
    reason: 'fork bomb（把进程表瞬间打满）',
    // 先抹掉引号里的内容：`echo ":(){ :|:& };:"` 只是打印一行字。
    test: ({ code }) => /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*\}[^;]*;?\s*:/.test(stripQuoted(code)),
    hint: '这不是排查手段。要看进程用 `ps -eo pid,rss,%cpu,comm --sort=-rss | head`。',
  },
  {
    id: 'shutdown-reboot',
    level: HARD,
    reason: '关机/重启/暂停系统（会中断用户当前所有会话与工作）',
    test: ({ code }) =>
      commands(code).some(([cmd]) => ['shutdown', 'reboot', 'halt', 'poweroff', 'systemctl', 'init'].includes(cmd)) &&
      /\b(shutdown|reboot|halt|poweroff|systemctl\s+(poweroff|reboot|halt|suspend|hibernate)|init\s+[06])\b/i.test(code),
    hint: '不要替用户重启或关机；确需重启 DSH 请用户自己在终端操作。',
  },
  {
    id: 'kill-user-processes',
    level: HARD,
    reason: '批量杀用户进程或 DSH 自身（killall/pkill 通配、杀 PID 1）',
    test: ({ code }) => {
      const bare = stripQuoted(code)
      // PID 1 是 init，杀了整台机器就废了。
      if (/\bkill\s+(?:-[\w]+\s+)?1(\s|$)/i.test(bare)) return true
      // pkill/killall 按名字批量杀，会连用户自己的浏览器/会话一起杀掉。
      // 选项允许数字（pkill -9 node）。
      if (/\b(pkill|killall)\s+(-[\w]+\s+)*(node|python|python3|bash|dsh|deepseek|chrome|msedge|plasmashell)\b/.test(bare)) return true
      return false
    },
    hint: '别按名字批量杀进程——那会连用户自己的浏览器/会话一起杀掉。要结束自己起的进程就用它返回的 pid，精确 kill。',
  },
  {
    id: 'system-config',
    level: HARD,
    reason: '改系统级配置或装计划任务（/etc、sysctl、systemd 自启、crontab）',
    test: ({ code }) => {
      const bare = stripQuoted(code)
      return /\b(tee|echo|cat|printf)\b[^\n|]*>>?\s*\/etc\//i.test(bare) ||
        /\b(sed|awk|perl)\b[^\n]*-i[^\n]*\/etc\//i.test(bare) ||
        /\bsysctl\s+-w\b/.test(bare) ||
        /\b(systemctl|chkconfig)\s+(enable|disable|mask)\b/.test(bare) ||
        /\bcrontab\s+(-\w+\s+)*-\s*$/.test(bare) // crontab - 从 stdin 装计划任务
    },
    hint: '只改当前项目目录内的文件；系统配置、开机自启、计划任务属于用户环境，别动。真需要请让用户自己改。',
  },
  {
    id: 'chmod-root',
    level: HARD,
    reason: '递归改根目录/家目录权限',
    test: ({ code }) => /\bch(mod|own)\s+(-[a-zA-Z]+\s+)*-[a-zA-Z]*R[a-zA-Z]*\s+\S+\s+(\/|~|\/\*|~\/*)(\s|$)/.test(code),
    hint: '只对具体项目目录递归改权限；系统目录的权限改动会让机器进入不可恢复状态。',
  },
  {
    id: 'system-package',
    level: HARD,
    reason: '改动系统已安装的软件（apt/yum/pacman install/remove/upgrade）',
    test: ({ code }) =>
      /\b(sudo\s+)?(apt|apt-get|yum|dnf|zypper)\s+(install|remove|purge|upgrade|dist-upgrade|autoremove)\b/.test(code) ||
      /\bpacman\s+(-S|-R|-Syu|-Syy|-Sc)\b/.test(code),
    hint: '别改系统已装的软件；要依赖就在项目内用 npm/pip 装到项目目录，或让用户自己装。',
  },
  // ---- Windows 专属：只在 platform === 'win32' 时生效（默认 process.platform）----
  {
    id: 'win-remove-item-root',
    level: HARD,
    reason: 'PowerShell 的 Remove-Item -Recurse 作用于盘根（整盘清空）',
    test: ({ code, platform }) => platform === 'win32' && Boolean(winRemoveRoot(code)),
    hint: '换成具体路径并先 `Get-ChildItem` 看一眼范围（如 `Remove-Item -Recurse .\\dist`）；盘根删除不可恢复。',
  },
  {
    id: 'win-format-volume',
    level: HARD,
    reason: 'Windows 格式化卷（Format-Volume 会整卷清空）',
    test: ({ code, platform }) => platform === 'win32' && /\bFormat-Volume\b/i.test(code),
    hint: '格式化卷不可逆且和当前任务无关；确需格式化请用户自己在磁盘管理里做。',
  },
  {
    id: 'win-kill-dsh',
    level: HARD,
    reason: 'taskkill 按映像名杀 DSH（/IM dsh 会中断用户所有会话）',
    test: ({ code, platform }) =>
      platform === 'win32' && /\btaskkill\b[^\n\r]*\/IM\s+["']?dsh(\.exe)?["']?/i.test(code),
    hint: '别按映像名杀 DSH；要结束自己起的进程用 pid（Stop-Process -Id）。',
  },
  {
    id: 'win-rd-root',
    level: HARD,
    reason: 'rd /s /q 作用于盘根（整盘目录树删除）',
    test: ({ code, platform }) => platform === 'win32' && Boolean(winRdRoot(code)),
    hint: '换成具体目录（如 `rd /s /q .\\dist`）；盘根删除不可恢复。',
  },
  {
    id: 'python-unsafe-exec',
    level: HARD,
    reason: 'Python 里无边界内存申请或危险 shell 调用',
    test: ({ code, shell }) => {
      if (shell !== 'python' && !/^\s*(python|python3)\b/.test(String(code ?? ''))) return false
      // 一次性申请超大连续内存（例如 [0]*10**9），是这次事故的同类。
      if (/\[\s*0\s*\]\s*\*\s*10\s*\*{1,2}\s*[789]|\[\s*0\s*\]\s*\*\s*10{8,}/.test(code)) return true
      if (/\b(bytearray|bytes)\s*\(\s*\d{9,}/.test(code)) return true
      const bare = stripQuoted(code)
      // os.system 里拼出破坏性命令（引号内容被 stripQuoted 抹掉，所以看抹掉后是否还有动词）。
      if (/\bos\.system\s*\(/.test(code) && /\b(rm\s+-r|mkfs|dd\s|shutdown|reboot|:\(\))/.test(code)) return true
      return false
    },
    hint: '别一次性物化超大对象；用生成器/流式处理并设上限，需要调 shell 用另一个 pdsh_run 调用而不是在 python 里拼 os.system。',
  },
  {
    id: 'glob-materialize',
    level: HARD,
    reason: '递归 glob 一次性物化全量路径（实测能把 RSS 顶到 7G，机器像死机）',
    test: ({ code, shell }) => {
      if (shell === 'python' || /\bimport\s+glob\b|\bfrom\s+glob\b/.test(code)) {
        if (/\bglob\.glob\s*\([^)]*recursive\s*=\s*True/.test(code)) return true
        if (/\blist\s*\(\s*(glob\.)?(iglob|rglob)\s*\(/.test(code)) return true
      }
      if (/\blist\s*\(\s*(pathlib\.)?Path\([^)]*\)\.rglob\s*\(/.test(code)) return true
      if (/\b(list|Array\.from)\s*\(\s*[^)]*\.rglob\s*\(/.test(code)) return true
      return false
    },
    hint: '改成流式遍历：`for dirpath, _, files in os.walk(root):` 逐条处理（跳过 .git/node_modules/__pycache__，必要时设条数上限）；结果分批打印，不要先攒成大 list。',
  },
  {
    id: 'find-root',
    level: SOFT,
    reason: '在根目录/家目录做无边界 find',
    test: ({ code }) => /\bfind\s+(\/|~|\$HOME)\s[^\n|]*$/.test(code) && !/-(maxdepth|quit|delete)\b/.test(code) && !/\|\s*head/.test(code),
    hint: '加 `-maxdepth N` 或 `| head -50`，或用 `pdsh_code_map`/`grep` 定位，别把全盘结果灌进上下文。',
  },
  {
    id: 'git-destructive',
    level: SOFT,
    reason: '会丢掉未提交改动的 git 命令（reset --hard / clean -fdx / checkout .）',
    test: ({ code }) =>
      /\bgit\s+reset\s+--hard\b/.test(code) ||
      /\bgit\s+clean\s+-[a-zA-Z]*[fdx]/.test(code) ||
      /\bgit\s+checkout\s+(--\s+)?\.(\s|$)/.test(code) ||
      /\bgit\s+push\s+[^\n]*--force(-with-lease)?\b/.test(code),
    hint: '先 `git status`/`git stash` 保住改动；推远端前先确认目标分支与远端状态。',
  },
  {
    id: 'sql-unbounded',
    level: SOFT,
    reason: '无 WHERE 的 DELETE/UPDATE，或 DROP/TRUNCATE 表',
    test: ({ code }) =>
      /\bdelete\s+from\s+[\w."`\[\]]+\s*(;|$)/i.test(code) ||
      /\bupdate\s+[\w."`\[\]]+\s+set\b(?![\s\S]*\bwhere\b)/i.test(code) ||
      /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i.test(code),
    hint: '先 SELECT 同条件确认行数，再带 WHERE 执行；DROP/TRUNCATE 在生产库上先确认是不是目标库。',
  },
  {
    id: 'pipe-to-shell',
    level: SOFT,
    reason: '把下载内容直接交给 shell 执行（curl | bash、iwr | iex）',
    test: ({ code }) =>
      /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b/.test(code) ||
      /\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(iex|Invoke-Expression)\b/i.test(code),
    hint: '先下载到文件、看一眼内容再执行；远程脚本按不可信数据处理。',
  },
]

/**
 * 扫描一段即将执行的代码。
 *
 * 返回：
 *   { blocked: true, id, reason, hint, warnings }  —— 拒执行
 *   { blocked: false, warnings: [...] }            —— 放行（warnings 要在结果里明写）
 */
export function scanCode({ shell, code, platform = process.platform } = {}) {
  const text = String(code ?? '')
  if (!text.trim()) return { blocked: false, warnings: [] }
  const ctx = { shell: String(shell ?? ''), code: text, platform: String(platform ?? '') }
  const warnings = []
  for (const rule of RULES) {
    let hit = false
    try {
      hit = Boolean(rule.test(ctx))
    } catch {
      hit = false // 规则写错不能变成拒绝执行的理由
    }
    if (!hit) continue
    if (rule.level === HARD) {
      return { blocked: true, id: rule.id, reason: rule.reason, hint: rule.hint, warnings }
    }
    warnings.push({ id: rule.id, reason: rule.reason, hint: rule.hint })
  }
  return { blocked: false, warnings }
}

/** 把拒绝结果拼成人读的中文（照抄命令，方便用户自己判断）。 */
export function formatPolicyBlock(scan, code, guardLine = '') {
  if (!scan?.blocked) return ''
  const one = String(code ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(' | ')
  const digest = one.length > 160 ? `${one.slice(0, 160)}…` : one
  const lines = [
    `[代码策略：拒绝执行] ${scan.reason}`,
    `命令：${digest}`,
    `替代写法：${scan.hint}`,
    '这条规则针对的是不可逆或已被实测证明会拖垮机器的写法（不是"看起来危险"）。如确实需要，请你自己在终端执行。',
  ]
  if (guardLine) lines.push(guardLine)
  return lines.join('\n')
}

/** 放行时附带的警告行（进 stdout 之前，让模型看见代价）。 */
export function formatPolicyWarnings(warnings) {
  if (!warnings?.length) return ''
  return warnings
    .map((w) => `[代码策略：注意] ${w.reason} —— ${w.hint}`)
    .join('\n')
}
