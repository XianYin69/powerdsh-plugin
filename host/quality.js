/**
 * 机器判据：每轮结束跑项目自己的自检命令，用事实回答"这轮办完没办完"。
 *
 * 反思的启发式判据（句末问号、承诺清单、异常结束）只是猜；项目本来就有
 * `npm test` / `npm run accept` 这类判据，红绿是事实。空命令 = 关（默认）。
 */
import { run } from './core.js'

/** 用户的命令本来就是一行 shell：Windows 走 cmd /c，POSIX 走 sh -c。platform 可注入以便单测。 */
export function shellFor(command, platform = process.platform) {
  return platform === 'win32' ? ['cmd', ['/d', '/s', '/c', command]] : ['sh', ['-c', command]]
}

/** 命令输出的尾巴（stdout + stderr，从尾部截断）。 */
export function tailOf(result, max = 1200) {
  const text = [result?.stdout, result?.stderr]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join('\n')
  return text.length > max ? text.slice(-max) : text
}

/**
 * 跑项目的自检命令。
 *
 * @param {string} root 项目根
 * @param {{ command?: string, timeoutMs?: number, exec?: Function }} options
 * @returns {Promise<{ran: boolean, ok: boolean, command: string, exitCode: number|null, durationMs: number, tail: string, reason?: string}>}
 */
export async function runQuality(root, { command = '', timeoutMs = 300000, exec = run } = {}) {
  const cmd = String(command ?? '').trim()
  if (!cmd) return { ran: false, ok: true, command: '', exitCode: null, durationMs: 0, tail: '', reason: 'no-command' }
  const [bin, args] = shellFor(cmd)
  const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : 300000
  const started = Date.now()
  const result = await exec(bin, args, { cwd: root, timeout: budget })
  const code = Number(result?.code)
  return {
    ran: true,
    ok: Boolean(result?.ok),
    command: cmd,
    exitCode: Number.isFinite(code) ? code : result?.ok ? 0 : 1,
    durationMs: Date.now() - started,
    tail: tailOf(result),
  }
}

/**
 * 机器判据压过启发式：自检红了，这一轮就是"没办完"，而且必须续推。
 * 绿了、没跑、没配——原样返回，不改任何判断。
 */
export function applyQuality(reflect, quality) {
  if (!quality?.ran || quality.ok) return reflect
  return { ...(reflect ?? {}), unfulfilled: true, forceContinue: true, why: 'quality-failed', quality }
}

/**
 * 该不该跑自检。默认只在有活动任务时跑：没有任务就没有"办完"可言，一轮十几秒不值。
 * config.qualityOnlyWhenTask 为 false 时回到"每轮都跑"。
 */
export function shouldRunQuality(config = {}, activeTask = null) {
  if (!String(config?.qualityCommand ?? '').trim()) return false
  if (config?.qualityOnlyWhenTask === false) return true
  return Boolean(activeTask)
}

/** 拼进续推指令的失败尾巴（绿了/没跑就是空串）。 */
export function qualityDirective(quality, { max = 1200 } = {}) {
  if (!quality?.ran || quality.ok) return ''
  const tail = String(quality.tail ?? '').trim().slice(-max)
  return [
    `项目自检失败（\`${quality.command}\` 退出码 ${quality.exitCode}，耗时 ${quality.durationMs}ms）：**先把它修绿再往下走**，不要宣布完成。`,
    tail ? '\`\`\`\n' + tail + '\n\`\`\`' : '(命令没有输出)',
  ].join('\n')
}
