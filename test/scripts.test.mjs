/** The acceptance script is code too: it must at least be runnable. */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/accept-readme.mjs', import.meta.url))

function run(args, timeout = 30_000) {
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { timeout }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

describe('scripts/accept-readme.mjs', () => {
  test('--help explains itself and exits 0', async () => {
    const { code, stdout } = await run(['--help'])
    assert.equal(code, 0)
    assert.match(stdout, /用法/)
    assert.match(stdout, /--live/)
  })
})
