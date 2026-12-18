import assert from 'node:assert/strict'
import test from 'node:test'
import { execSettings, configureExec, formatExec, isolationArgs, isolationCandidate, runProgram } from '../host/exec.js'

// 隔离方案的核心是「子进程放进独立 systemd user scope + 内存硬限」：
// 不隔离时子进程继承 DSH 自己的 scope，而该 scope OOMPolicy=stop ——
// 内核 OOM 杀掉其中任何一个进程，systemd 会把整个 scope 停掉，宿主 DSH 被连坐。
// 这里只做纯函数级 + 判定级断言，不真的去跑会吃内存的东西。

test('isolationCandidate：只有 Linux 且有 user bus 才可能隔离', () => {
  assert.equal(isolationCandidate({ platform: 'win32', env: { XDG_RUNTIME_DIR: '/run/user/1000' } }), false)
  assert.equal(isolationCandidate({ platform: 'darwin', env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=x' } }), false)
  assert.equal(isolationCandidate({ platform: 'linux', env: {} }), false)
  assert.equal(isolationCandidate({ platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1000' } }), true)
  assert.equal(isolationCandidate({ platform: 'linux', env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' } }), true)
})

test('isolationArgs：拼出 systemd-run --user --scope 参数，属性按 MemoryMax/MemorySwapMax 排', () => {
  assert.deepEqual(isolationArgs('bash', ['-c', 'echo hi'], { memoryMaxMb: 4096, memorySwapMaxMb: 0 }), [
    '--user',
    '--scope',
    '-p',
    'MemoryMax=4096M',
    '-p',
    'MemorySwapMax=0M',
    '--quiet',
    '--',
    'bash',
    '-c',
    'echo hi',
  ])
  // 不设上限（0）就只隔离不加硬限。
  assert.deepEqual(isolationArgs('bash', ['-c', 'true'], { memoryMaxMb: 0 }), ['--user', '--scope', '--quiet', '--', 'bash', '-c', 'true'])
})

test('isolationArgs：把参数里的 $ 转义成 $$（systemd-run 会展开 $VAR / ${...}）', () => {
  const args = isolationArgs('bash', ['-c', 'echo "$HOME" "${!A[@]}"'], { memoryMaxMb: 512 })
  assert.equal(args.at(-1), 'echo "$$HOME" "$${!A[@]}"')
  assert.equal(args.at(-3), 'bash')
})

test('isolationArgs：不含 $ 的 code（含引号/换行/中文）原样透传，不经过 shell 转义', () => {
  const code = "printf '%s' '中文 ✓ it'\\''s'\necho \"第二行\""
  const args = isolationArgs('bash', ['-c', code], { memoryMaxMb: 512 })
  assert.equal(args.at(-1), code)
  assert.equal(args.at(-3), 'bash')
})

test('configureExec：默认隔离开、内存上限 4096MB、swap 0；改配置返回生效副本', () => {
  const before = execSettings()
  configureExec({ isolate: false, memoryMaxMb: 512, memorySwapMaxMb: 128 })
  assert.deepEqual(execSettings(), { defaultShell: '', isolate: false, memoryMaxMb: 512, memorySwapMaxMb: 128 })
  configureExec({ isolate: true, memoryMaxMb: 4096, memorySwapMaxMb: 0 })
  assert.equal(execSettings().isolate, true)
  assert.equal(execSettings().memoryMaxMb, 4096)
  // 还原，别影响同进程其它测试
  configureExec({ isolate: before.isolate, memoryMaxMb: before.memoryMaxMb, memorySwapMaxMb: before.memorySwapMaxMb })
})

test('configureExec：非数字/负值不覆盖已有值', () => {
  configureExec({ memoryMaxMb: 1024 })
  configureExec({ memoryMaxMb: 'not-a-number' })
  assert.equal(execSettings().memoryMaxMb, 1024)
  configureExec({ memoryMaxMb: -5 })
  assert.equal(execSettings().memoryMaxMb, 1024)
  configureExec({ memoryMaxMb: 4096 })
})

test('隔离开着时 runProgram 仍然拿到完整 stdout/stderr 与退出码（fail-open 或真隔离都成立）', async () => {
  const result = await runProgram({ shell: 'bash', code: 'echo isolated-ok; echo err-line >&2; exit 3' })
  if (result.error) return // 没有 bash 的机器上不假绿也不假红
  assert.equal(result.code, 3)
  assert.match(result.stdout, /isolated-ok/)
  assert.match(result.stderr, /err-line/)
})

test('隔离开着时 cwd 与 env 仍然传给子进程', async () => {
  process.env.PDSH_ISO_TEST = 'v1'
  const result = await runProgram({ shell: 'bash', code: 'echo "$PDSH_ISO_TEST"; pwd' })
  delete process.env.PDSH_ISO_TEST
  if (result.error) return
  assert.match(result.stdout, /v1/)
})

test('隔离开着时超时仍然杀进程组并立刻返回', async () => {
  const started = Date.now()
  const result = await runProgram({ shell: 'bash', code: 'sleep 30', timeoutMs: 500 })
  const elapsed = Date.now() - started
  assert.equal(result.timedOut, true)
  assert.ok(elapsed < 5000, `超时应立刻返回，实际 ${elapsed}ms`)
})

test('隔离关掉后照旧直接 spawn（不经过 systemd-run）', async () => {
  configureExec({ isolate: false })
  const result = await runProgram({ shell: 'bash', code: 'echo direct-ok' })
  configureExec({ isolate: true })
  if (result.error) return
  assert.equal(result.code, 0)
  assert.match(result.stdout, /direct-ok/)
})

test('隔离开着时 bash 变量展开仍正常（$ 转义不破坏 shell 语义）', async () => {
  const result = await runProgram({ shell: 'bash', code: 'X=hello; echo "$X"; echo "${X}world"; echo $?' })
  if (result.error) return
  assert.equal(result.code, 0)
  assert.match(result.stdout, /hello/)
  assert.match(result.stdout, /helloworld/)
  // 没转义时 systemd-run 会打这行噪声，转义后 stderr 必须干净。
  assert.equal(result.stderr.includes('Invalid environment variable name'), false)
})

test('隔离开着时持久 shell 的状态回传仍然工作（wrapBash 的 ${!A[@]} 不被 systemd 展开）', async () => {
  const key = 'iso-persist-test'
  const first = await runProgram({ shell: 'bash', code: 'export PDSH_ISO_KEEP=kept; echo one', key })
  if (first.error) return
  assert.equal(first.code, 0)
  assert.equal(first.stderr.includes('Invalid environment variable name'), false)
  const second = await runProgram({ shell: 'bash', code: 'echo "$PDSH_ISO_KEEP"', key })
  assert.match(second.stdout, /kept/)
})

test('formatExec 标出 SIGKILL（可能是内存硬限打中），不静默当作普通退出', () => {
  const text = formatExec({ shell: 'python', code: null, signal: 'SIGKILL', stdout: '', stderr: '', durationMs: 282, timedOut: false })
  assert.match(text, /SIGKILL/)
  assert.match(text, /MemoryMax/)
  // 超时那条路不重复标（超时已经有自己的说明）。
  const timedOut = formatExec({ shell: 'python', code: null, signal: 'SIGKILL', stdout: '', stderr: '', durationMs: 500, timedOut: true, timeoutMs: 500 })
  assert.equal(timedOut.includes('MemoryMax'), false)
})
