import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  BUS_ERRORS,
  buildEnvelope,
  callEntity,
  createEntity,
  encodeEnvelope,
  inputSchema,
  outputSchema,
  parseReply,
  readEntities,
  renderMainPy,
  renderOpStub,
  routeEntities,
  smsHomeOf,
} from '../host/sms.js'

const tmpHome = () => fs.mkdtemp(path.join(os.tmpdir(), 'pdsh-sms-'))

async function seedEntity(home, kind, name, info) {
  const dir = path.join(home, 'program_files', kind, name)
  await fs.mkdir(path.join(dir, 'scripts'), { recursive: true })
  await fs.writeFile(path.join(dir, 'info.json'), JSON.stringify(info, null, 2), 'utf8')
  await fs.writeFile(path.join(dir, 'scripts', 'main.py'), 'print(1)', 'utf8')
  return dir
}

test('smsHomeOf：配置 > env > 平台默认', () => {
  assert.equal(smsHomeOf({ smsHome: 'C:/cfg' }, { SMS_HOME: 'C:/env' }, 'win32', 'C:/Users/u'), 'C:/cfg')
  assert.equal(smsHomeOf({}, { SMS_HOME: 'C:/env' }, 'win32', 'C:/Users/u'), 'C:/env')
  assert.equal(smsHomeOf({}, { LOCALAPPDATA: 'C:/Local' }, 'win32', 'C:/Users/u'), path.join('C:/Local', 'SMS'))
  assert.equal(smsHomeOf({}, {}, 'linux', '/home/u'), path.join('/home/u', '.sms'))
})

test('信封：字段齐、编码成一行', () => {
  const envelope = buildEnvelope({ op: 'demo.echo', body: { a: 1 }, dst: 'demo-svc' })
  for (const key of ['mid', 'ts', 'type', 'src', 'dst', 'op', 'body', 'meta']) assert.ok(key in envelope, key)
  assert.equal(envelope.type, 'call')
  assert.equal(envelope.src, 'pdsh')
  assert.equal(envelope.op, 'demo.echo')
  const line = encodeEnvelope(envelope)
  assert.equal(line.includes('\n'), false)
  assert.equal(JSON.parse(line).body.a, 1)
})

test('parseReply：取最后一行的 JSON；error.code 判失败；没 JSON 说清楚', () => {
  const okReply = parseReply('log line\n{"ok":true,"text":"hi"}\n')
  assert.equal(okReply.ok, true)
  assert.equal(okReply.out.text, 'hi')
  const bad = parseReply('{"ok":false,"error":{"code":4002,"message":"no op"}}')
  assert.equal(bad.ok, false)
  assert.equal(bad.errorCode, 4002)
  const none = parseReply('just text')
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no-json-in-stdout')
  assert.equal(BUS_ERRORS[4002], 'op 不在本服务清单')
})

test('readEntities：只认 info.json，services 与 applications 都扫', async () => {
  const home = await tmpHome()
  await seedEntity(home, 'services', 'alpha-svc', { info: 'quantum-service/v1.1', kind: 'service', id: 'QID-B-1', name: 'alpha-svc', description: '甲', keywords: ['甲'], ops: [{ name: 'alpha.run' }] })
  await seedEntity(home, 'applications', 'beta-app', { info: 'quantum-service/v1.1', kind: 'application', id: 'QID-A-2', name: 'beta-app', description: '乙', keywords: ['乙'], ops: [{ name: 'beta.show' }] })
  await fs.mkdir(path.join(home, 'program_files', 'services', 'empty-dir'), { recursive: true })
  const entities = await readEntities(home)
  assert.deepEqual(entities.map((row) => row.name).sort(), ['alpha-svc', 'beta-app'])
  assert.equal(entities.find((row) => row.name === 'beta-app').kind, 'application')
})

test('routeEntities：关键词命中排前面，空查询返回空', async () => {
  const home = await tmpHome()
  await seedEntity(home, 'services', 'code-impact-search', { info: 'quantum-service/v1.1', kind: 'service', id: 'QID-B-1', name: 'code-impact-search', description: '改代码前影响面调查：符号引用点、导入图、调用链', keywords: ['影响面', '调用链'], ops: [{ name: 'impact.build' }] })
  await seedEntity(home, 'services', 'aesthetics', { info: 'quantum-service/v1.1', kind: 'service', id: 'QID-B-2', name: 'aesthetics', description: '审美检查', keywords: ['审美'], ops: [{ name: 'aes.check' }] })
  const entities = await readEntities(home)
  const ranked = routeEntities(entities, '改代码前先看影响面')
  assert.equal(ranked[0].name, 'code-impact-search')
  assert.ok(ranked[0].why.some((w) => w.startsWith('keyword:')))
  assert.deepEqual(routeEntities(entities, ''), [])
})

test('callEntity：成功路径写出信封并解析回复', async () => {
  const home = await tmpHome()
  await seedEntity(home, 'services', 'demo-svc', { info: 'quantum-service/v1.1', kind: 'service', id: 'QID-B-1', name: 'demo-svc', description: 'd', keywords: [], ops: [{ name: 'demo.echo' }] })
  const [entry] = await readEntities(home)
  let seen = null
  const fakeRun = async (command, argv, options) => {
    seen = { command, argv, cwd: options.cwd, input: options.input }
    return { ok: true, code: 0, stdout: '{"ok":true,"text":"done"}\n', stderr: '', ms: 5 }
  }
  const result = await callEntity(entry, { op: 'demo.echo', body: { x: 1 }, run: fakeRun })
  assert.equal(result.ok, true)
  assert.equal(result.out.text, 'done')
  assert.equal(seen.command, 'python')
  assert.deepEqual(seen.argv, ['-B', 'scripts/main.py'])
  assert.equal(seen.cwd, entry.dir)
  const sent = JSON.parse(String(seen.input).trim())
  assert.equal(sent.op, 'demo.echo')
  assert.equal(sent.body.x, 1)
})

test('callEntity：op 不在清单 4002、danger 拒调、entry 缺失、python 不可用', async () => {
  const home = await tmpHome()
  await seedEntity(home, 'services', 'demo-svc', { info: 'quantum-service/v1.1', kind: 'service', id: 'QID-B-1', name: 'demo-svc', description: 'd', keywords: [], ops: [{ name: 'demo.echo' }], permissions: { danger: true } })
  const [entry] = await readEntities(home)
  const wrongOp = await callEntity(entry, { op: 'demo.nope', run: async () => ({ ok: true, code: 0, stdout: '{}' }) })
  assert.equal(wrongOp.errorCode, 4002)
  const danger = await callEntity(entry, { op: 'demo.echo', run: async () => ({ ok: true, code: 0, stdout: '{}' }) })
  assert.equal(danger.reason, 'entity-requires-danger')
  const safe = { ...entry, permissions: {} }
  const missing = await callEntity({ ...safe, entry: 'scripts/nope.py' }, { op: 'demo.echo' })
  assert.equal(missing.reason, 'entry-missing')
  const noPython = await callEntity(safe, { op: 'demo.echo', run: async () => ({ ok: false, spawnError: true, stdout: '', stderr: 'ENOENT', ms: 0 }) })
  assert.equal(noPython.reason, 'python-unavailable')
})

test('createEntity：生成 8 个文件、info.json 字段与占位 QID', async () => {
  const home = await tmpHome()
  const created = await createEntity({
    home,
    name: 'demo-svc',
    description: '演示服务',
    keywords: ['演示'],
    ops: [{ name: 'demo.echo', timeout_ms: 15000, params: [{ name: 'text', required: true }] }],
  })
  assert.equal(created.ok, true)
  assert.equal(created.pendingQid, true)
  assert.equal(created.qid, 'QID-B-PENDING-demo-svc')
  for (const rel of ['info.json', 'README.md', 'flow/flow.json', 'flow/nodes/echo-in.json', 'flow/nodes/echo-out.json', 'node/echo.md', 'scripts/main.py', 'scripts/echo.py']) {
    await fs.access(path.join(created.dir, rel))
  }
  const info = JSON.parse(await fs.readFile(path.join(created.dir, 'info.json'), 'utf8'))
  assert.equal(info.info, 'quantum-service/v1.1')
  assert.equal(info.mode, 'spawn')
  assert.equal(info.entry, 'scripts/main.py')
  assert.equal(info.ops[0].name, 'demo.echo')
  assert.equal(info.ops[0].in, 'flow/nodes/echo-in.json')
  assert.deepEqual(info.requires.capabilities, ['bus.invoke.v1'])
  const flow = JSON.parse(await fs.readFile(path.join(created.dir, 'flow', 'flow.json'), 'utf8'))
  assert.equal(flow.flow, 'v1')
  assert.equal(flow.ref_id, info.id)
  const main = await fs.readFile(path.join(created.dir, 'scripts', 'main.py'), 'utf8')
  assert.match(main, /JSONL/)
  assert.match(main, /4002/)
  assert.match(main, /demo\.echo/)
})

test('createEntity：同名拒绝、force 覆盖、显式 qid 不再是待生成', async () => {
  const home = await tmpHome()
  const first = await createEntity({ home, name: 'demo-svc', description: 'a', ops: [{ name: 'demo.echo' }] })
  assert.equal(first.ok, true)
  const again = await createEntity({ home, name: 'demo-svc', description: 'b', ops: [{ name: 'demo.echo' }] })
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'already-exists')
  const forced = await createEntity({ home, name: 'demo-svc', description: 'b', ops: [{ name: 'demo.echo' }], force: true })
  assert.equal(forced.ok, true)
  const withQid = await createEntity({ home, name: 'other-svc', description: 'c', ops: [{ name: 'other.run' }], qid: 'QID-B-REAL.1234abcd' })
  assert.equal(withQid.pendingQid, false)
  assert.equal(withQid.qid, 'QID-B-REAL.1234abcd')
})

test('schema 与 main.py 生成：入参用 params、出参有 ok/error.code', () => {
  const input = inputSchema('demo.echo', [{ name: 'text', kind: 'str', required: true }, { name: 'json', kind: 'boolean' }])
  assert.deepEqual(input.required, ['text'])
  assert.equal(input.properties.json.type, 'boolean')
  assert.equal(input.additionalProperties, false)
  const output = outputSchema('demo.echo')
  assert.equal(output.properties.ok.type, 'boolean')
  assert.equal(output.properties.error.properties.code.type, 'integer')
  const main = renderMainPy('demo-svc', [{ name: 'demo.echo', timeout_ms: 5000 }])
  // Windows 上 stdin/stdout 默认 ANSI 代码页，中文会乱码——两个流都要强制 UTF-8。
  assert.match(main, /for stream in \(sys\.stdin, sys\.stdout\):/)
  assert.match(main, /"demo\.echo"/)
  assert.match(main, /5000/)
  assert.match(main, /raise SystemExit\(main\(\)\)/)
  const stub = renderOpStub('demo-svc', 'demo.echo')
  assert.match(stub, /for stream in \(sys\.stdin, sys\.stdout\):/)
  assert.match(stub, /demo\.echo 还没实现/)
})