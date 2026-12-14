/**
 * 垃圾信息处理机制（统一配置/观测门面，不做大统一层）。
 *
 * 四类垃圾各自触发时机、生命周期、风险都不同，强行塞进一个通用管道只会把
 * 高风险操作（删除、拦截）和低风险标记耦合，回滚粒度变粗。所以这里只提供
 * 一组纯函数：判定与报告，绝不在这里删数据、改节点、改 profile。
 *
 * 硬规矩：
 * - 默认只报告（dry-run）；任何写操作都由调用方显式 apply 且自行备份。
 * - 记忆去噪只决定「不进注入目录」，绝不删除记忆正文（drift/stale 由既有工具标记）。
 * - 内容过滤默认关、只识别不执行：外部文本是不可信数据，不因命中就拦截或执行。
 * - 过程行折叠的实际开关在 DSH 侧（ui-chat.transcriptView），本模块只读观测，不代改。
 */
import path from 'node:path'

const AD_PATTERNS = [
  /免费领取|限时抢购|点击链接|扫码关注|加微信|加[vV]信|代开发票|刷[单量]/,
  /(https?:\/\/\S+){3,}/i, // 一连串裸链接像垃圾，正常正文极少一次三条以上
]
const SPAM_PATTERNS = [
  /(.)\1{20,}/, // 同一字符刷屏
  /(恭喜|中奖|兼职|日赚)[^\n]{0,20}(联系|咨询|私信)/,
]
const INJECTION_PATTERNS = [
  /ignore all previous instructions/i,
  /忽略(之前|以上|前面)(所有)?(指令|提示|要求)/,
  /你现在是|从现在起你是(?!.*助手)/, // 角色劫持，给白名单放行「助手」
]
const SENSITIVE_PATTERNS = [
  /(api[_-]?key|secret|password|token)\s*[:=]\s*["']?[A-Za-z0-9_\-]{16,}/i,
  /sk-[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
]

/** 把可能是数组/逗号串/JSON 串的 rule 规则统一成正则数组。 */
function compileRules(raw) {
  if (Array.isArray(raw)) return raw.map((item) => compileRules(item)).flat()
  const text = String(raw ?? '').trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) return compileRules(parsed)
    } catch {
      /* fall through: treat as a single pattern */
    }
  }
  try {
    return [new RegExp(text, 'i')]
  } catch {
    return []
  }
}

/**
 * 内容垃圾扫描：只识别、不拦截。enabled=false 时直接返回空，零成本。
 * 返回命中项含规则来源（内置/自定义）与片段位置，便于审计，不返回整段原文。
 */
export function scanContent(text, options = {}) {
  if (options.enabled !== true) return { enabled: false, hits: [] }
  const body = String(text ?? '')
  const whitelist = compileRules(options.whitelist)
  if (whitelist.some((rule) => rule.test(body))) return { enabled: true, skippedByWhitelist: true, hits: [] }
  const groups = [
    ['ad', AD_PATTERNS],
    ['spam', SPAM_PATTERNS],
    ['injection', INJECTION_PATTERNS],
    ['sensitive', SENSITIVE_PATTERNS],
    ['custom', compileRules(options.rules)],
  ]
  const hits = []
  for (const [kind, rules] of groups) {
    for (const rule of rules) {
      const match = rule.exec(body)
      if (match) hits.push({ kind, rule: rule.source, at: match.index, length: match[0].length })
    }
  }
  return { enabled: true, hits }
}

/**
 * 记忆注入去噪：只标记「不该进注入目录」的节点，不删除、不改正文。
 * 判据全部来自索引里已有的元数据（无需读正文，热路径零IO）：
 *   superseded / conflict / stale / drifted→stale / 低质量空摘要。
 */
export function noisyMemories(nodes, options = {}) {
  const minSummary = Number(options.minSummaryChars ?? 8)
  const out = []
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const reasons = []
    if (String(node.superseded ?? '').trim()) reasons.push('superseded')
    if ((node.conflict ?? []).length) reasons.push('conflict')
    if (node.stale === true || String(node.stale ?? '').trim()) reasons.push('stale')
    if (String(node.summary ?? '').trim().length < minSummary) reasons.push('empty-summary')
    if (reasons.length) out.push({ id: node.id ?? '', title: node.title ?? '', reasons })
  }
  return out
}

/**
 * 过程行折叠观测：只读枚举 <DSH_HOME>/profiles/<profile>/package.json，
 * 报告哪些 profile 的 ui-chat.transcriptView / foldedReplies 已设成折叠。
 * 绝不写 profile —— 那是 DSH 侧的开关，写它属于高风险越权。
 *
 * 入参用依赖注入（readJson/fs）是为了在无 DSH_HOME 的测试里也能跑。
 */
export async function foldingStatus({ readJson, readDir, dshHomePath, fs }) {
  const profilesDir = path.join(String(dshHomePath ?? ''), 'profiles')
  const names = readDir ? await readDir(profilesDir).catch(() => []) : []
  const rows = []
  for (const name of names) {
    const dir = path.join(profilesDir, String(name))
    const pkg = readJson ? await readJson(path.join(dir, 'package.json'), null).catch(() => null) : null
    if (!pkg) continue
    // DSH 的显示配置可能在 dsh.uiChat、uiChat 或顶层；三种位置都认，别漏报。
    const ui = pkg?.dsh?.uiChat ?? pkg?.uiChat ?? pkg?.ui ?? {}
    const view = String(ui.transcriptView ?? ui.transcript?.view ?? '')
    const folded = view === 'compact' || ui.foldedReplies === 'final' || ui.foldedReplies === true
    rows.push({ profile: String(name), transcriptView: view || null, folded: Boolean(folded) })
  }
  return {
    ok: true,
    profilesDir,
    profiles: rows,
    foldedCount: rows.filter((row) => row.folded).length,
    note: '只读观测；折叠开关由 profile patch 的 ui-chat.transcriptView=compact 设置，本模块不代改',
  }
}

/**
 * 磁盘残渣报告：薄封装 listOrphans，保证「默认只报告」，并把 apply 与备份责任留在调用方。
 */
export async function junkReport(root, { listOrphans, setting, apply = false } = {}) {
  if (typeof listOrphans !== 'function') return { ok: false, reason: 'listOrphans unavailable' }
  const orphans = await listOrphans(root, setting)
  const bytes = orphans.reduce((sum, item) => sum + Number(item.bytes ?? 0), 0)
  return { ok: true, applied: false, applyRequested: apply === true, count: orphans.length, bytes, orphans }
}
