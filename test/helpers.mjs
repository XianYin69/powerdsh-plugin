/**
 * Test helpers: every case runs in a throwaway git repo inside a throwaway
 * parent directory, and the plugin's global state (project registry, per
 * session prefs) is redirected to a throwaway DSH_HOME.
 *
 * Why a parent directory: startTask() parks worktrees at
 * `<dir-of-root>/.pdsh-worktrees/<name>-<task>`, so removing the parent cleans
 * the repo and its worktrees in one go.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { git } from '../host/core.js'

const created = []

/** Register a path for cleanupAll(). */
export function track(target) {
  created.push(target)
  return target
}

/** Remove every tracked directory, newest first. */
export async function cleanupAll() {
  for (const target of created.splice(0).reverse()) {
    await fs.rm(target, { recursive: true, force: true }).catch(() => {})
  }
}

export async function tmpDir(prefix) {
  return track(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
}

/**
 * Point dshHome() at a throwaway directory. Call it from `before()`: core.js
 * reads DSH_HOME on every call, so no import-order constraint applies.
 */
export async function isolateHome() {
  const home = await tmpDir('pdsh-home-')
  process.env.DSH_HOME = home
  return home
}

/** A real git repository with one commit on `main`, inside its own parent. */
export async function makeRepo({ name = 'repo' } = {}) {
  const parent = await tmpDir('pdsh-case-')
  const root = path.join(parent, name)
  await fs.mkdir(root, { recursive: true })
  await git(root, 'init', '-q', '-b', 'main')
  await git(root, 'config', 'user.email', 'test@example.com')
  await git(root, 'config', 'user.name', 'pdsh test')
  await git(root, 'config', 'commit.gpgsign', 'false')
  await git(root, 'config', 'tag.gpgsign', 'false')
  await fs.writeFile(path.join(root, 'app.txt'), 'v1\n', 'utf8')
  await git(root, 'add', '-A')
  await git(root, 'commit', '-q', '-m', 'init')
  return { root, parent }
}

export async function read(p) {
  return fs.readFile(p, 'utf8')
}

export async function readJsonFile(p) {
  return JSON.parse(await read(p))
}

export async function listFiles(dir) {
  return (await fs.readdir(dir).catch(() => [])).sort()
}

export function revOut(result) {
  return result.ok ? result.stdout.trim() : undefined
}

export async function branchTip(root, branch) {
  return revOut(await git(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`))
}

/** Repo-relative paths of a commit tree. `-z` keeps non-ASCII paths unquoted. */
export async function treeFiles(root, ref) {
  const r = await git(root, 'ls-tree', '-r', '--name-only', '-z', ref)
  return r.ok ? r.stdout.split('\0').filter(Boolean) : []
}

/**
 * A faithful stand-in for the Harness `Session`: events carry their seq, `seq`
 * is the tip, and `snapshotEvents(from, to)` returns only the half-open window
 * — which is what makes the journal cursor (and "never twice") testable.
 */
export function makeFakeSession(events, { id = 's1', firstLiveSeq = 0 } = {}) {
  const log = events.map((event, seq) => ({ ...event, seq }))
  const calls = []
  return {
    id,
    calls,
    header: { id },
    firstLiveSeq,
    seq: log.length,
    snapshotEvents(from, to) {
      calls.push([from, to])
      return log.filter((event) => event.seq >= from && event.seq < to)
    },
  }
}

/** Wait (briefly) for a fire-and-forget host task to produce a side effect. */
export async function eventually(check, { timeoutMs = 4000, stepMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  return false
}
