/**
 * SMS 兼容层（部分实现 smsocket 软总线的作用，全部离线、不起任何服务）：
 *
 *   发现  readEntities(home)  —— 扫 $SMS_HOME 下 program_files 的 services 与 applications，每个子目录读 info.json
 *   决策  routeEntities(...)  —— 用 name/keywords/description/ops 做确定性打分，选出该用哪个服务
 *   调用  callEntity(...)     —— 按实体的 spawn 协议：python -B <entry>，stdin 逐行 JSONL 信封，stdout 每行一个 JSON
 *   创建  createEntity(...)   —— 生成一个可安装的实体包（info.json/flow/nodes/scripts/main.py/README）
 *
 * 协议取自真实实体（code-impact-search/README.md + scripts/main.py）：
 *   信封 {"op":"<域.动词>","body":{...}}（每行一个）；每行回一个 JSON；
 *   错误码 4001 信封/参数非法、4002 op 不存在、4100 内部错误/能力缺失、4022 超时。
 *
 * 诚实边界：QID 必须由 SMS 自己的 qid.py 生成，本机没有那个工具，所以 createEntity 只认你显式给的 qid，
 * 没给就写 QID-B-PENDING-<name> 并在 README 里标明「待 SMS 生成」——不编造看起来合法的 QID。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

/** 轻量分词（与 slim.js 的无关，后者重写后不再导出）：英文词 + 中文二字组，去停用词。 */
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'not', 'you', 'can', '的', '了', '是', '在', '和', '与', '也', '就', '都', '而', '或', '把', '被', '对', '从', '到', '这', '那', '个'])
export function tokenize(text) {
  const out = new Set()
  const source = String(text ?? '').toLowerCase()
  for (const word of source.match(/[a-z0-9_$-]{2,}/g) ?? []) if (!STOP.has(word)) out.add(word)
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2)
      if (!STOP.has(bigram)) out.add(bigram)
    }
  }
  return out
}

export const BUS_ERRORS = { 4001: '信封/参数非法', 4002: 'op 不在本服务清单', 4100: '内部错误或能力缺失', 4022: '超时' }
export const DEFAULT_TIMEOUT_MS = 60000

/** $SMS_HOME 解析：配置 > env SMS_HOME > Windows 的 %LOCALAPPDATA%/SMS > ~/.sms。 */
export function smsHomeOf(config = {}, env = process.env, platform = process.platform, home = os.homedir()) {
  const fromConfig = String(config?.smsHome ?? '').trim()
  if (fromConfig) return fromConfig
  const fromEnv = String(env?.SMS_HOME ?? '').trim()
  if (fromEnv) return fromEnv
  if (platform === 'win32') {
    const local = String(env?.LOCALAPPDATA ?? '').trim() || path.join(home, 'AppData', 'Local')
    return path.join(local, 'SMS')
  }
  return path.join(home, '.sms')
}

// ------------------------------------------------------------------ 信封

let midSeq = 0
function nextMid() {
  midSeq += 1
  return `pdsh-${Date.now().toString(36)}-${midSeq.toString(36)}`
}

/** 软总线信封（mid/ts/type/src/dst/op/body/meta）。字段名与 SMS 的 envelope 一致，多的只有 meta。 */
export function buildEnvelope({ op, body = {}, src = 'pdsh', dst = '', meta = {}, type = 'call', mid, ts } = {}) {
  return {
    mid: mid ?? nextMid(),
    ts: ts ?? new Date().toISOString(),
    type,
    src,
    dst,
    op: String(op ?? ''),
    body: body ?? {},
    meta: meta ?? {},
  }
}

export function encodeEnvelope(envelope) {
  return JSON.stringify(envelope)
}

/** 解析返回：逐行取最后一个可解析 JSON；有 error.code 就是失败。 */
export function parseReply(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).filter((line) => line.trim())
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value = JSON.parse(lines[i])
      if (value && typeof value === 'object') {
        const code = Number(value?.error?.code)
        const ok = value.ok === undefined ? !Number.isFinite(code) : value.ok === true
        return { ok, out: value, errorCode: Number.isFinite(code) ? code : null, lines: lines.length }
      }
    } catch {
      // 继续往前找：有些服务会先打日志。
    }
  }
  return { ok: false, out: null, errorCode: null, lines: lines.length, reason: 'no-json-in-stdout' }
}

// ------------------------------------------------------------------ 发现

/** 扫一处实体根：services 与 applications 各一层子目录，认 info.json。 */
export async function readEntities(home) {
  const base = path.join(String(home ?? ''), 'program_files')
  const out = []
  for (const kind of ['services', 'applications']) {
    const dir = path.join(base, kind)
    const names = await fs.readdir(dir).catch(() => [])
    for (const name of names.sort()) {
      const infoFile = path.join(dir, name, 'info.json')
      const raw = await fs.readFile(infoFile, 'utf8').catch(() => null)
      if (raw === null) continue
      let info = null
      try { info = JSON.parse(raw) } catch { continue }
      if (!info || typeof info !== 'object') continue
      out.push({
        dir: path.join(dir, name),
        folder: name,
        kind: String(info.kind ?? kind.slice(0, -1)),
        qid: String(info.id ?? ''),
        name: String(info.name ?? name),
        version: String(info.version ?? ''),
        description: String(info.description ?? ''),
        keywords: Array.isArray(info.keywords) ? info.keywords.map((k) => String(k)) : [],
        ops: Array.isArray(info.ops) ? info.ops : [],
        entry: String(info.entry ?? ''),
        mode: String(info.mode ?? 'spawn'),
        python: String(info.python ?? ''),
        permissions: info.permissions ?? {},
      })
    }
  }
  return out
}

// ------------------------------------------------------------------ 决策

/**
 * 路由打分：确定性、可解释。
 * 名字命中 +3（完全相同 +6）、keyword 命中 +2、description 词元命中 +1、op 名命中 +1.5。
 */
export function routeEntities(entries, query, { limit = 5 } = {}) {
  const q = String(query ?? '').trim()
  if (!q) return []
  const tokens = tokenize(q)
  const lower = q.toLowerCase()
  const scored = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    let score = 0
    const why = []
    const name = String(entry.name ?? '').toLowerCase()
    if (name && (name === lower || lower.includes(name) || name.includes(lower))) {
      score += name === lower ? 6 : 3
      why.push('name')
    }
    for (const keyword of entry.keywords ?? []) {
      const key = String(keyword).toLowerCase()
      if (key && (lower.includes(key) || tokens.has(key))) { score += 2; why.push('keyword:' + keyword) }
    }
    const descTokens = tokenize(entry.description)
    let descHits = 0
    for (const token of tokens) if (descTokens.has(token)) descHits += 1
    if (descHits) { score += descHits; why.push('description:' + descHits) }
    for (const op of entry.ops ?? []) {
      const opName = String(op?.name ?? '').toLowerCase()
      if (!opName) continue
      for (const token of tokens) if (opName.includes(token)) { score += 1.5; why.push('op:' + op.name); break }
    }
    if (score > 0) scored.push({ name: entry.name, qid: entry.qid, kind: entry.kind, score: Number(score.toFixed(2)), why, ops: (entry.ops ?? []).map((op) => String(op?.name ?? '')).filter(Boolean), description: entry.description })
  }
  return scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, Math.max(1, limit))
}

// ------------------------------------------------------------------ 调用

function runSpawn(command, args, { cwd, input, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    let child
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true })
    } catch (error) {
      resolve({ ok: false, code: null, stdout: '', stderr: String(error?.message ?? error), ms: 0, spawnError: true })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { child.kill() } catch {} }, Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS))
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, code: null, stdout, stderr: stderr + String(error?.message ?? error), ms: Date.now() - started, spawnError: true })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: !timedOut && code === 0, code, stdout, stderr, ms: Date.now() - started, timedOut })
    })
    try {
      child.stdin?.end(input ?? '')
    } catch {
      // 客户端不读 stdin 也不该让调用方崩。
    }
  })
}

/**
 * 调一个实体：按 spawn 协议把信封写成一行、读到 stdout、解析最后一行 JSON。
 * run 可注入（测试不需要真起 python）。
 */
export async function callEntity(entry, { op, body = {}, src = 'pdsh', timeoutMs = DEFAULT_TIMEOUT_MS, python = 'python', run = runSpawn, env } = {}) {
  if (!entry || !entry.dir) return { ok: false, reason: 'no-entity' }
  const known = (entry.ops ?? []).map((row) => String(row?.name ?? ''))
  if (known.length && !known.includes(op)) {
    return { ok: false, reason: 'op-not-in-service', errorCode: 4002, ops: known }
  }
  if (entry.permissions?.danger === true) return { ok: false, reason: 'entity-requires-danger', hint: '这个实体声明了 danger 权限，不自动调' }
  const entryFile = path.join(entry.dir, entry.entry || 'scripts/main.py')
  const exists = await fs.access(entryFile).then(() => true, () => false)
  if (!exists) return { ok: false, reason: 'entry-missing', path: entryFile }
  const envelope = buildEnvelope({ op, body, src, dst: entry.qid || entry.name, meta: { service: entry.name } })
  const result = await run(python, ['-B', entry.entry || 'scripts/main.py'], {
    cwd: entry.dir,
    input: encodeEnvelope(envelope) + '\n',
    timeoutMs,
    env: env ?? process.env,
  })
  if (result.spawnError) {
    return { ok: false, reason: 'python-unavailable', detail: String(result.stderr ?? '').slice(0, 300), hint: '换 python 解释器：配置 smsPython（例如 py）或确保 python 在 PATH' }
  }
  const parsed = parseReply(result.stdout)
  return {
    ok: Boolean(result.ok && parsed.ok),
    op,
    service: entry.name,
    qid: entry.qid,
    envelope,
    out: parsed.out,
    errorCode: parsed.errorCode ?? (result.timedOut ? 4022 : result.ok ? null : 4100),
    ms: result.ms,
    exitCode: result.code,
    stderr: String(result.stderr ?? '').slice(0, 800),
  }
}

// ------------------------------------------------------------------ 创建插件包

export function inputSchema(opName, params = []) {
  const properties = {}
  const required = []
  for (const param of params) {
    const name = String(param && param.name ? param.name : '')
    if (!name) continue
    const kind = String(param && param.kind ? param.kind : 'str')
    properties[name] = kind === 'boolean' ? { type: 'boolean' } : kind === 'int' ? { type: 'integer' } : { type: 'string' }
    if (param && param.required === true) required.push(name)
  }
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', title: opName + ' 入参', type: 'object', properties, required, additionalProperties: false }
}

export function outputSchema(opName) {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: opName + ' 出参',
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      result: {},
      text: { type: 'string' },
      exit_code: { type: 'integer' },
      error: { type: 'object', properties: { code: { type: 'integer' }, message: { type: 'string' } } },
    },
  }
}

/** 生成符合 spawn 协议的入口：stdin 逐行 JSONL 信封，每行回一个 JSON。 */
export function renderMainPy(name, ops = []) {
  const table = ops
    .map((op) => {
      const opName = String(op && op.name ? op.name : '')
      const slug = opName.split('.').pop() || 'op'
      const spec = { script: 'scripts/' + slug + '.py', timeout: Number(op && op.timeout_ms) || 30000 }
      return '    ' + JSON.stringify(opName) + ': ' + JSON.stringify(spec) + ','
    })
    .join('\n')
  const header = [
    '#!/usr/bin/env python3',
    '"""' + name + ' — 量子服务入口（quantum-service/v1.1，由 PowerDSH 生成）。',
    '',
    '协议：stdin 每行一个 JSONL 信封 {"op": "<域.动词>", "body": {...}}；每行回一个 JSON 结果。',
    '错误码：4001 = 信封/参数非法；4002 = op 不存在；4100 = 内部错误/能力缺失；4022 = 超时。',
    '"""',
    'from __future__ import annotations',
    '',
    'import json',
    'import os',
    'import subprocess',
    'import sys',
    '',
    'HERE = os.path.dirname(os.path.abspath(__file__))',
    'SERVICE_ROOT = os.path.dirname(HERE)',
    '',
    'OPS = {',
    table,
    '}',
    '',
  ].join('\n')
  const body = [
    'def reply(ok, result=None, text="", code=None, message=""):',
    '    payload = {"ok": bool(ok)}',
    '    if result is not None:',
    '        payload["result"] = result',
    '    if text:',
    '        payload["text"] = text',
    '    if code is not None:',
    '        payload["error"] = {"code": int(code), "message": message}',
    '    return json.dumps(payload, ensure_ascii=False)',
    '',
    '',
    'def handle(envelope):',
    '    op = str(envelope.get("op") or "")',
    '    if op not in OPS:',
    '        return reply(False, code=4002, message="op 不在清单: " + op)',
    '    spec = OPS[op]',
    '    script = os.path.join(SERVICE_ROOT, spec["script"])',
    '    if not os.path.isfile(script):',
    '        return reply(False, code=4100, message="能力脚本缺失: " + spec["script"], text="这个 op 的实现还没写：补上 " + spec["script"])',
    '    body = envelope.get("body") or {}',
    '    try:',
    '        proc = subprocess.run(',
    '            [sys.executable, "-B", script],',
    '            input=json.dumps(body, ensure_ascii=False),',
    '            capture_output=True, text=True, encoding="utf-8", errors="replace",',
    '            timeout=spec["timeout"] / 1000.0, cwd=SERVICE_ROOT,',
    '        )',
    '    except subprocess.TimeoutExpired:',
    '        return reply(False, code=4022, message="能力超时")',
    '    out = (proc.stdout or "").strip()',
    '    try:',
    '        parsed = json.loads(out) if out else None',
    '    except Exception:',
    '        parsed = None',
    '    if parsed is not None:',
    '        return json.dumps(parsed, ensure_ascii=False)',
    '    return reply(proc.returncode == 0, text=out, code=None if proc.returncode == 0 else 4100, message=(proc.stderr or "").strip()[-400:])',
    '',
    '',
    'def main():',
    '    # Windows 上 stdin/stdout 默认是 ANSI 代码页，中文会乱码 —— 两个都强制 UTF-8。',
    '    for stream in (sys.stdin, sys.stdout):',
    '        if hasattr(stream, "reconfigure"):',
    '            try:',
    '                stream.reconfigure(encoding="utf-8", errors="replace")',
    '            except Exception:',
    '                pass',
    '    for line in sys.stdin:',
    '        line = line.strip()',
    '        if not line:',
    '            continue',
    '        try:',
    '            envelope = json.loads(line)',
    '        except Exception:',
    '            print(reply(False, code=4001, message="信封不是 JSON"), flush=True)',
    '            continue',
    '        if not isinstance(envelope, dict):',
    '            print(reply(False, code=4001, message="信封必须是对象"), flush=True)',
    '            continue',
    '        print(handle(envelope), flush=True)',
    '    return 0',
    '',
    '',
    'if __name__ == "__main__":',
    '    raise SystemExit(main())',
    '',
  ].join('\n')
  return header + body
}
// ------------------------------------------------------------------ 创建插件包

/** 每个 op 一个可跑的占位脚本：读 stdin 的 body，回一个带 TODO 的 JSON。 */
export function renderOpStub(name, opName) {
  return [
    '#!/usr/bin/env python3',
    '"""' + opName + ' 的能力脚本（PowerDSH 生成的占位实现）。',
    '',
    '约定：stdin 收 body 的 JSON，stdout 回一个 JSON（{ok, result, text}）。',
    '把下面的 echo 换成真正的实现，或外调你已有的脚本。',
    '"""',
    'import json',
    'import sys',
    '',
    '',
    'def main():',
    '    for stream in (sys.stdin, sys.stdout):',
    '        if hasattr(stream, "reconfigure"):',
    '            try:',
    '                stream.reconfigure(encoding="utf-8", errors="replace")',
    '            except Exception:',
    '                pass',
    '    raw = sys.stdin.read() or "{}"',
    '    try:',
    '        body = json.loads(raw)',
    '    except Exception:',
    '        print(json.dumps({"ok": False, "error": {"code": 4001, "message": "body 不是 JSON"}}, ensure_ascii=False))',
    '        return 0',
    '    print(json.dumps({"ok": True, "result": {"echo": body}, "text": "' + opName + ' 还没实现（占位脚本）"}, ensure_ascii=False))',
    '    return 0',
    '',
    '',
    'if __name__ == "__main__":',
    '    raise SystemExit(main())',
    '',
  ].join('\n')
}

function slugOf(opName) {
  return String(opName ?? '').split('.').pop() || 'op'
}

/**
 * 生成一个可安装的实体包：info.json + flow + node 文档 + scripts + README。
 *
 * QID：只认显式传入的 qid。本机没有 SMS 的 qid.py，编不出合法 QID —— 没传就写
 * QID-B-PENDING-<name> 并在 README 里标明「待 SMS 生成」，不伪造看起来合法的 id。
 */
export async function createEntity({
  home,
  name,
  description = '',
  keywords = [],
  ops = [],
  qid = '',
  version = '0.1.0',
  kind = 'service',
  permissions = {},
  python = '3.10+',
  force = false,
} = {}) {
  const target = String(name ?? '').trim()
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(target)) return { ok: false, reason: 'bad-name', hint: 'kebab-case：小写字母/数字/连字符' }
  const opList = (Array.isArray(ops) ? ops : []).filter((op) => op && op.name)
  if (!opList.length) return { ok: false, reason: 'no-ops', hint: '至少给一个 op，形如 {name:"demo.echo", timeout_ms:30000}' }
  const dir = path.join(String(home ?? ''), 'program_files', kind === 'application' ? 'applications' : 'services', target)
  if (!force) {
    const exists = await fs.access(dir).then(() => true, () => false)
    if (exists) return { ok: false, reason: 'already-exists', dir, hint: '换名字，或 force=true 覆盖（同名文件会被重写）' }
  }
  const pendingQid = !qid
  const id = qid || 'QID-B-PENDING-' + target
  const opsOut = opList.map((op) => {
    const opName = String(op.name)
    const slug = slugOf(opName)
    return {
      name: opName,
      in: 'flow/nodes/' + slug + '-in.json',
      out: 'flow/nodes/' + slug + '-out.json',
      stream: op.stream === true,
      qos: Number(op.qos) || 2,
      timeout_ms: Number(op.timeout_ms) || 30000,
      params: Array.isArray(op.params) ? op.params : [],
    }
  })
  const info = {
    info: 'quantum-service/v1.1',
    kind: kind === 'application' ? 'application' : 'service',
    id,
    name: target,
    version,
    keywords: (Array.isArray(keywords) ? keywords : []).map((k) => String(k)),
    description: String(description ?? ''),
    mode: 'spawn',
    entry: 'scripts/main.py',
    flow: 'flow/flow.json',
    readme: 'README.md',
    ops: opsOut.map((op) => ({ name: op.name, in: op.in, out: op.out, stream: op.stream, qos: op.qos, timeout_ms: op.timeout_ms })),
    events: [],
    dependencies: [],
    permissions: { tools: permissions.tools ?? [], network: permissions.network === true, danger: permissions.danger === true },
    python,
    env_scope: 'scripts/ 与 flow 各节点',
    requires: { protocols: [], capabilities: ['bus.invoke.v1'] },
  }
  const flow = {
    flow: 'v1',
    ref_service: target,
    ref_id: id,
    source_skill: null,
    nodes: opsOut.map((op) => ({
      id: op.name.split('.').join('-'),
      title: op.name,
      doc: 'node/' + slugOf(op.name) + '.md',
      script: 'scripts/' + slugOf(op.name) + '.py',
      desc: String(description ?? ''),
      next: [],
    })),
  }
  const files = {}
  files['info.json'] = JSON.stringify(info, null, 2) + '\n'
  files['flow/flow.json'] = JSON.stringify(flow, null, 2) + '\n'
  files['scripts/main.py'] = renderMainPy(target, opsOut)
  for (const op of opsOut) {
    const slug = slugOf(op.name)
    files['flow/nodes/' + slug + '-in.json'] = JSON.stringify(inputSchema(op.name, op.params), null, 2) + '\n'
    files['flow/nodes/' + slug + '-out.json'] = JSON.stringify(outputSchema(op.name), null, 2) + '\n'
    files['node/' + slug + '.md'] = '# ' + op.name + '\n\n' + String(description ?? '') + '\n\n- 入参：' + op.in + '\n- 出参：' + op.out + '\n- 实现：scripts/' + slug + '.py（占位，待替换）\n'
    files['scripts/' + slug + '.py'] = renderOpStub(target, op.name)
  }
  const readme = []
  readme.push('# ' + target)
  readme.push('')
  readme.push('> 量子服务 · quantum-service/v1.1 · QID ' + id + (pendingQid ? '（占位：本机没有 SMS 的 qid.py，装进 SMS 前必须用它的 QID 生成器替换）' : ''))
  readme.push('')
  readme.push(String(description ?? ''))
  readme.push('')
  readme.push('## 来源')
  readme.push('')
  readme.push('- 由 PowerDSH 的 pdsh_sms create 生成（离线，未启动 SMS）。')
  readme.push('- 落库请走 SMS 自己的流程：python -B sms-suite.py import <这个目录> --entity')
  readme.push('')
  readme.push('## ops（域.动词）')
  readme.push('')
  for (const op of opsOut) readme.push('- ' + op.name + ' — schema ' + op.in + '，占位实现 scripts/' + slugOf(op.name) + '.py')
  readme.push('')
  readme.push('## 启动')
  readme.push('')
  readme.push('spawn 形态，入口 scripts/main.py；stdin 逐行读 JSONL 信封。示例（在仓库根执行）：')
  readme.push('')
  readme.push('    echo {"op":"' + opsOut[0].name + '","body":{}} | python -B scripts/main.py')
  readme.push('')
  readme.push('## 错误码')
  readme.push('')
  readme.push('| code | 含义 |')
  readme.push('|---|---|')
  readme.push('| 4001 | 信封/参数非法 |')
  readme.push('| 4002 | op 不在本服务 ops 清单 |')
  readme.push('| 4100 | 内部错误或能力缺失 |')
  readme.push('| 4022 | 能力超时 |')
  readme.push('')
  readme.push('## 权限')
  readme.push('')
  readme.push('- tools: ' + JSON.stringify(info.permissions.tools) + '；network: ' + String(info.permissions.network) + '；danger: ' + String(info.permissions.danger))
  readme.push('')
  files['README.md'] = readme.join('\n')
  const written = []
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, String(content ?? ''), 'utf8')
    written.push(rel)
  }
  return {
    ok: true,
    name: target,
    dir,
    qid: id,
    pendingQid,
    ops: opsOut.map((op) => op.name),
    written: written.sort(),
    nextSteps: pendingQid
      ? ['用 SMS 的 QID 生成器换掉 info.json 的 id 与 flow/flow.json 的 ref_id', '补 scripts/<op>.py 的真实实现', 'python -B sms-suite.py import ' + dir + ' --entity']
      : ['补 scripts/<op>.py 的真实实现', 'python -B sms-suite.py import ' + dir + ' --entity'],
  }
}
