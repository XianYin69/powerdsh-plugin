/**
 * 能力升级路由（本地、离线、零模型调用的纯记账）。
 *
 * 为什么存在：以前「什么时候花更多钱」靠模型自觉（系统提示里那句「连续两次
 * 修不好就 pdsh_search solve」），便宜模型经常不自觉。这里把判断收进代码：
 * 复用 exec-guard 已有的连续失败信号（pdsh_run 连败），加上插件自己发起的
 * 蒸馏/巩固/压缩摘要的模型调用失败——同一目标连续失败 ≥ N 次后，下一次
 * 该目标的模型调用自动路由到更强的模型（upgradeProvider/upgradeModel），
 * 成功一次即回落。没配升级路由时只记账，在 /state 里可见。
 *
 * 「验收不过」也走同一个入口：蒸馏回不出节点、巩固回查不过、压缩摘要失败，
 * 都算该目标的 failure，连败同样触发升级。
 */

export const DEFAULT_UPGRADE_CONFIG = Object.freeze({
  // 同一目标连续失败几次后升级下一次调用。
  upgradeFailStreakMax: 2,
  // 升级路由：两个都填了才真的升级；留空 = 只记账不路由（行为同旧版）。
  upgradeProvider: '',
  upgradeModel: '',
})

const normalize = (config = {}) => {
  const cfg = { ...DEFAULT_UPGRADE_CONFIG, ...(config ?? {}) }
  const n = Math.floor(Number(cfg.upgradeFailStreakMax))
  return {
    failStreakMax: Number.isFinite(n) && n >= 1 ? n : DEFAULT_UPGRADE_CONFIG.upgradeFailStreakMax,
    provider: String(cfg.upgradeProvider ?? '').trim(),
    model: String(cfg.upgradeModel ?? '').trim(),
  }
}

export const upgradeKeyOf = (...parts) => parts.filter((p) => p !== undefined && p !== null && String(p) !== '').join(':')

/**
 * 创建一个升级路由器。目标 key 由调用方定（如 'distill'、`run:<sid>`）；
 * 时钟可注入便于测试。所有方法同步，失败只记不抛。
 */
export function createUpgradeRouter(config = {}, { now = () => Date.now() } = {}) {
  let cfg = normalize(config)
  const targets = new Map() // key → { streak, upgradedAt, upgradedCount, lastError, lastSuccessAt }

  const stateOf = (key) => {
    const id = String(key ?? 'default')
    let state = targets.get(id)
    if (!state) {
      state = { streak: 0, upgradedAt: null, upgradedCount: 0, lastError: '', lastSuccessAt: null }
      targets.set(id, state)
    }
    return state
  }

  return {
    configure(next = {}) {
      cfg = normalize(next)
    },
    get limit() {
      return { ...cfg }
    },
    /** 记一次失败：首次跨过阈值的那一次记 upgradedAt（升级动作只发生一次）。 */
    recordFailure(key, { reason = '' } = {}) {
      const state = stateOf(key)
      const before = state.streak >= cfg.failStreakMax
      state.streak += 1
      state.lastError = String(reason ?? '').slice(0, 200)
      if (!before && state.streak >= cfg.failStreakMax) {
        state.upgradedAt = now()
        state.upgradedCount += 1
      }
      return { ...state }
    },
    /** 记一次成功：连败清零、升级回落。 */
    recordSuccess(key) {
      const state = stateOf(key)
      state.streak = 0
      state.upgradedAt = null
      state.lastError = ''
      state.lastSuccessAt = now()
      return { ...state }
    },
    /** 这个目标的下一次模型调用走哪条路由。upgraded 按当前阈值动态判定，configure 后旧连败也能触发。 */
    routeOf(key) {
      const state = stateOf(key)
      const upgraded = state.streak >= cfg.failStreakMax && cfg.provider !== '' && cfg.model !== ''
      return {
        key: String(key ?? 'default'),
        upgraded,
        provider: upgraded ? cfg.provider : null,
        model: upgraded ? cfg.model : null,
        streak: state.streak,
        failStreakMax: cfg.failStreakMax,
        upgradedAt: state.upgradedAt,
        lastError: state.lastError,
        reason: upgraded ? `连续失败 ${state.streak} 次，自动升级到 ${cfg.provider}/${cfg.model}，成功后回落` : '',
      }
    },
    /** /state 观测：每个目标的记账快照。 */
    snapshot() {
      return {
        provider: cfg.provider,
        model: cfg.model,
        failStreakMax: cfg.failStreakMax,
        targets: [...targets.entries()].map(([key, state]) => ({ key, ...state })),
      }
    },
  }
}
