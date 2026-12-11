/**
 * 去重读护栏：同一轮里重复读同一目标时，直接回上次的结果，省掉一次输入。
 * 只对「纯读」动作生效；写入/删除永不缓存。
 */

const READ_TOOLS = new Set([
  'pdsh_code_slice',
  'pdsh_memory_get',
  'pdsh_fetch',
  'pdsh_code_map',
  'ops_inspect_local_file',
  'ops_read_files',
  'read_file',
  'Read',
])

/** 判断一次工具调用是不是可缓存的纯读。 */
export function isReadCall(name, args) {
  const tool = String(name ?? '')
  if (!READ_TOOLS.has(tool) && !READ_TOOLS.has(tool.split(':').pop())) return false
  // 带 save / 写入副作用的读不算纯读。
  if (args && (args.save === true || args.write === true)) return false
  return true
}

/** 缓存键：工具名 + 稳定序列化的参数（键序无关）。 */
export function callKey(name, args) {
  const stable = (value) => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
    if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
    const keys = Object.keys(value).sort()
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
  }
  return String(name ?? '') + ' ' + stable(args ?? {})
}

/**
 * 一轮内的读缓存。每轮结束由调用方 reset，所以不会跨轮返回陈旧内容。
 */
export function createReadCache({ maxEntries = 40 } = {}) {
  const store = new Map()
  return {
    get(name, args) {
      const key = callKey(name, args)
      return store.has(key) ? store.get(key) : null
    },
    set(name, args, value) {
      if (!isReadCall(name, args)) return null
      const key = callKey(name, args)
      if (store.size >= maxEntries) {
        const oldest = store.keys().next().value
        if (oldest !== undefined) store.delete(oldest)
      }
      store.set(key, value)
      return key
    },
    size() {
      return store.size
    },
    reset() {
      store.clear()
    },
  }
}