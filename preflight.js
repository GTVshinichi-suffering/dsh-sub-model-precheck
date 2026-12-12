/**
 * 预检核心逻辑。**这里不出现任何 @deepseek-ai 导入** —— 所有 DSH 依赖都从
 * index.js 传进来，所以 DSH 升级只需要动 compat.js。
 *
 * 两段式判定（用户选的口径）：
 *   第一段 本地：能列目录 = 这个 provider 至少有条登录会话在盘上；再叠一层"20 分钟内的旧结论直接复用"。
 *   第二段 真探针：走一次 ctx.llm.stream 的最小请求，成功即"真能调"，失败码直接给出原因。
 *
 * 探针开销：不设 maxTokens（推理模型给 maxTokens 过小会误判成 EMPTY_RESPONSE /
 * INVALID_MODEL_MAX_TOKENS），只靠一句要求单字的提示词让模型自己停，实际输出通常个位数 token。
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 探针提示词：要求单字回复，把输出压到最短。 */
export const PROBE_PROMPT = 'Reply with exactly one word: pong'

/**
 * 探针用的最低思考档位，按优先级从低到高。
 *
 * ⚠️ 只能用在**模型自己公布的档位列表**里真实存在的值：
 * 猜一个不存在的档位会让探针返回 INVALID_MODEL_REASONING / UNSUPPORTED_REASONING_EFFORT，
 * 而这两个码在 DEFINITIVE_CODES 里是"确定性不可用"——那就会把好模型判死并拦住真实调用。
 * 这是本插件最危险的失效模式之一，所以下面 `minimalEffort()` 取不到就**干脆不传**。
 */
const EFFORT_PREFERENCE = Object.freeze(['none', 'minimal', 'low', 'lowest'])

/** 每个 (provider, model) 的最低档位，探过就不再问；null 表示"问了但没有可用档位"。 */
const probeEffortCache = new Map()

/**
 * 解析某个模型可用于探针的最低思考档位。
 * 顺序：名字命中 EFFORT_PREFERENCE → 目录里的第一档（DSH 目录按升序）→ 不传。
 * @param {{ resolveModelInfo?: (provider: string, model: string) => Promise<any> }} llm
 * @param {string} provider
 * @param {string} model
 * @param {number} timeoutMs
 * @returns {Promise<string | undefined>}
 */
export async function minimalEffort(llm, provider, model, timeoutMs) {
  const key = `${provider}\u0000${model}`
  if (probeEffortCache.has(key)) return probeEffortCache.get(key) ?? undefined
  let chosen
  try {
    if (typeof llm.resolveModelInfo !== 'function') throw new Error('no resolveModelInfo')
    const info = await withTimeout(
      Promise.resolve().then(() => llm.resolveModelInfo(provider, model)),
      timeoutMs,
    )
    const reasoning = info === undefined || info === null ? undefined : info.reasoning
    const efforts = reasoning === undefined || reasoning === null ? undefined : reasoning.efforts
    if (Array.isArray(efforts) && efforts.length > 0) {
      const ids = efforts
        .map(effort => (effort === null || typeof effort !== 'object' ? undefined : effort.id))
        .filter(id => typeof id === 'string' && id.length > 0)
      for (const candidate of EFFORT_PREFERENCE) {
        const hit = ids.find(id => id.toLowerCase() === candidate)
        if (hit !== undefined) { chosen = hit; break }
      }
      // 一个都认不出来：目录是升序的，第一档就是最低档。
      if (chosen === undefined && ids.length > 0) chosen = ids[0]
    }
  } catch {
    chosen = undefined
  }
  probeEffortCache.set(key, chosen ?? null)
  return chosen
}

/**
 * 正在探针中的 messages 数组（身份判重）。
 * llm/stream 是瀑布事件，探针自己也会穿过它；用它做重入保护，
 * 避免"探针触发拦截、拦截又发探针"的无限递归。用 WeakSet 不持有引用。
 */
const PROBE_MESSAGES = new WeakSet()

/** 某个请求是不是本插件发出的探针。 */
export function isProbeRequest(options) {
  return options !== null && typeof options === 'object' && PROBE_MESSAGES.has(options.messages)
}

/** 订阅型 provider 的 id（与 dsh-plugin-subscriptions 注册的一致）。 */
export const SUBSCRIPTION_PROVIDERS = Object.freeze(['codex', 'claude', 'grok', 'copilot', 'google-ai-ultra'])

/** 人类可读的 provider 名。 */
export const PROVIDER_LABELS = Object.freeze({
  codex: 'ChatGPT / Codex',
  claude: 'Claude',
  grok: 'Grok',
  copilot: 'GitHub Copilot',
  'google-ai-ultra': 'Google AI Ultra',
})

/**
 * "确定性不可用"的失败码：这些情况下重试换不来成功，值得在真调用前直接拦下。
 * 表外的码一律当"不确定"，只报告不拦截——错误拦截一次真实调用，比多花一次探针伤害大得多。
 */
export const DEFINITIVE_CODES = Object.freeze(new Set([
  'AUTH',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'ACCOUNT_TOKEN_INVALID',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_QUOTA',
  'QUOTA',
  'RATE_LIMIT',
  'SERVER',
  'MODEL_UNSUPPORTED',
  'UNKNOWN_MODEL',
  'NO_ADAPTER',
  'INVALID_MODEL_REASONING',
  'UNSUPPORTED_REASONING_EFFORT',
  'CLIENT_UPGRADE_REQUIRED',
  'CONTENT_REFUSED',
]))

/** 失败码 → 一句人话，说明"为什么现在不能调 / 该怎么办"。 */
export function describeCode(code) {
  switch (code) {
    case 'RATE_LIMIT': return '限流窗口已关闭，等窗口重开（响应头里若给了重开时间会一并记录）'
    case 'QUOTA': return '额度/余额用尽'
    case 'ACCOUNT_QUOTA': return '账号额度用尽，去官方计费页补充'
    case 'AUTH':
    case 'INVALID_CREDENTIAL':
    case 'MISSING_CREDENTIAL':
    case 'ACCOUNT_TOKEN_INVALID':
    case 'ACCOUNT_SIGN_IN_REQUIRED': return '登录态失效，需要到 设置 → 订阅 里重新登录'
    case 'SERVER': return '服务端故障/过载（就是你说的 server overloaded）'
    case 'TRANSPORT': return '网络层失败（DNS/TLS/连接被拒，即 api request failed 的一种）'
    case 'TIMEOUT': return '探针超时，未能确认；可能是网络慢或服务端卡住'
    case 'EMPTY_RESPONSE': return '服务端回了空内容，多半是瞬时抖动，判为"不确定"'
    case 'ABORTED': return '探针被取消'
    case 'MODEL_UNSUPPORTED':
    case 'UNKNOWN_MODEL':
    case 'NO_ADAPTER': return '这个 provider/模型没有被任何适配器接管，选错了路由'
    default: return `未归类的失败（${code}）`
  }
}

/** 从失败码判断是否确定性不可用。 */
export function isDefinitive(code) {
  if (typeof code !== 'string') return false
  if (DEFINITIVE_CODES.has(code)) return true
  // 未分类的 HTTP 状态：429 与 5xx 同样是确定性信号。
  if (/^HTTP_\d{3}$/.test(code)) {
    const status = Number(code.slice(5))
    return status === 429 || (status >= 500 && status <= 599)
  }
  return false
}

/** 一个 provider 是不是订阅型（决定是否纳入默认扫描范围）。 */
export function isSubscriptionProvider(provider) {
  return SUBSCRIPTION_PROVIDERS.includes(provider)
}

/** 给 provider 一个可读名字。 */
export function providerLabel(provider) {
  return PROVIDER_LABELS[provider] ?? provider
}

/**
 * 带超时的 Promise 竞速，超时返回 undefined（绝不 reject 到调用方）。
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T | undefined>}
 * @template T
 */
export function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(undefined)
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(undefined)
      },
    )
  })
}

/**
 * 订阅插件的用量数据目录。
 * 这是**另一个插件的私有布局**，不是 DSH 组件；读不到就整体降级（见 HANDOFF）。
 * @returns {string}
 */
export function subscriptionUsageDir() {
  const home = process.env.DSH_HOME
  const base = typeof home === 'string' && home.length > 0 ? home : join(homedir(), '.dsh')
  return join(base, 'plugins', 'subscriptions', 'usage')
}

/**
 * 配额类失败"什么时候真的会恢复"。
 *
 * 用户口径：**时限和 subscription 给的刷新时间一模一样**。唯一可靠来源是订阅插件的
 * 磁盘快照 `usage/<provider>/open.json` 的 `entries[].resetsAt`（epoch ms）。
 * 规则：在所有 `quotaUsedPercent >= 100` 的 open 窗口里取**最早**的 resetsAt
 * ——任一窗口先重开就停止拦截，宁可少拦也不多拦。
 * 拿不到（无文件/无该字段/没有耗尽窗口）返回 undefined，由调用方降级。
 * @param {string} provider
 * @returns {Promise<{ resetsAt: number, observedAt: number } | undefined>}
 */
export async function quotaResetAt(provider) {
  try {
    const file = join(subscriptionUsageDir(), provider, 'open.json')
    const doc = JSON.parse(await readFile(file, 'utf8'))
    const entries = Array.isArray(doc?.entries) ? doc.entries : []
    let earliest = Number.POSITIVE_INFINITY
    let observedAt = 0
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      if (entry.status !== 'open') continue
      const used = entry.quotaUsedPercent
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 100) continue
      const fromField = typeof entry.resetsAt === 'number' ? entry.resetsAt : undefined
      const fromRange = Array.isArray(entry.resetRange) && typeof entry.resetRange[1] === 'number'
        ? entry.resetRange[1]
        : undefined
      const reset = fromField ?? fromRange
      if (typeof reset !== 'number' || !Number.isFinite(reset)) continue
      if (reset < earliest) {
        earliest = reset
        observedAt = typeof entry.quotaObservedAt === 'number' ? entry.quotaObservedAt : 0
      }
    }
    if (!Number.isFinite(earliest)) return undefined
    return { resetsAt: earliest, observedAt }
  } catch {
    return undefined
  }
}

/** 人工不干预就不会自愈的失败码：按订阅窗口算，不按分钟算。 */
export const QUOTA_CODES = Object.freeze(new Set(['QUOTA', 'ACCOUNT_QUOTA']))

/** 配额窗口拿不到时退多久（用户口径：宁可少烧探针）。 */
export const QUOTA_FALLBACK_MS = 6 * 60 * 60_000

/** 任何结论的保鲜期上限：7 天。防止上游给一个荒谬的远期时间把模型永久钉死。 */
export const MAX_TTL_MS = 7 * 24 * 60 * 60_000

/** 缺省保鲜期：成功与失败都 20 分钟（用户口径）。 */
export const DEFAULT_TTL = Object.freeze({ successTtlMs: 20 * 60_000, failureTtlMs: 20 * 60_000 })

/**
 * 算出一条结论该保鲜到什么时候（epoch ms），并顺带把依据记进 verdict。
 *
 * 分档（每档都有实测依据，改前先读 docs/HANDOFF.md 第 3 节）：
 * - 可调用：配置的成功 TTL。
 * - 配额类：订阅插件的窗口 resetsAt；拿不到退 6 小时。
 * - 其它失败：配置的失败 TTL，但被 providerRetryAfterMs 压短（下限 30 秒）。
 * - 上限一律 7 天。
 * @param {object} verdict
 * @param {{ successTtlMs: number, failureTtlMs: number }} ttl
 * @returns {Promise<object>} 同一个 verdict，补上 cacheUntil 与 ttlBasis
 */
export async function resolveCacheUntil(verdict, ttl) {
  const now = verdict.checkedAt
  const cap = now + MAX_TTL_MS
  const clampCap = value => Math.min(value, cap)

  if (verdict.status === 'callable') {
    return { ...verdict, cacheUntil: clampCap(now + ttl.successTtlMs), ttlBasis: 'success' }
  }

  if (QUOTA_CODES.has(verdict.code)) {
    const window = await quotaResetAt(verdict.provider)
    if (window !== undefined && window.resetsAt > now) {
      return {
        ...verdict,
        cacheUntil: clampCap(window.resetsAt),
        ttlBasis: 'quota-window',
        quotaResetsAt: window.resetsAt,
        quotaObservedAt: window.observedAt,
      }
    }
    return {
      ...verdict,
      cacheUntil: clampCap(now + QUOTA_FALLBACK_MS),
      ttlBasis: 'quota-fallback',
    }
  }

  const hint = verdict.providerRetryAfterMs
  if (typeof hint === 'number' && Number.isFinite(hint) && hint > 0) {
    const span = Math.max(30_000, Math.min(ttl.failureTtlMs, hint))
    return { ...verdict, cacheUntil: clampCap(now + span), ttlBasis: 'provider-hint' }
  }
  return { ...verdict, cacheUntil: clampCap(now + ttl.failureTtlMs), ttlBasis: 'failure-ttl' }
}

/**
 * 判定缓存：TTL 分开记成功与失败，因为"挂了 12 小时"和"刚恢复"需要的保鲜期不同。
 * 结果永远带上 checkedAt，UI 与工具输出都要如实标注"这是几分钟前的结论"。
 */
export class VerdictCache {
  /**
   * @param {{ successTtlMs: number, failureTtlMs: number }} ttl
   */
  constructor(ttl) {
    this.ttl = ttl
    this.entries = new Map()
  }

  /** 缓存的 key。 */
  static key(provider, model) {
    return `${provider}\u0000${model}`
  }

  /** 命中且未过期则返回，否则 undefined。 */
  get(provider, model) {
    const entry = this.entries.get(VerdictCache.key(provider, model))
    if (entry === undefined) return undefined
    const now = Date.now()
    const age = now - entry.verdict.checkedAt
    if (now > entry.verdict.cacheUntil) {
      this.entries.delete(VerdictCache.key(provider, model))
      return undefined
    }
    return { ...entry.verdict, ageMs: age, fromCache: true }
  }

  /** 写入一条结论。 */
  set(verdict) {
    this.entries.set(VerdictCache.key(verdict.provider, verdict.model), { verdict })
  }

  /** 清空（force 重探用）。 */
  clear() {
    this.entries.clear()
  }

  /** 所有未过期结论，供面板读取。 */
  list() {
    const now = Date.now()
    const out = []
    for (const [key, entry] of this.entries) {
      const age = now - entry.verdict.checkedAt
      if (now > entry.verdict.cacheUntil) {
        this.entries.delete(key)
        continue
      }
      out.push({ ...entry.verdict, ageMs: age, fromCache: true })
    }
    return out
  }
}

/**
 * 第一段：本地体检 —— 找出"哪些 provider 现在真的有可用目录"。
 * 能列出模型目录本身就证明盘上有登录会话（订阅插件的 listModels 需要会话），
 * 所以这一步零网络代价以外的成本、零 token、零密钥读取。
 * @param {object} deps
 * @param {{ listProviders(): {id: string, name: string}[], listModels(provider: string): Promise<{id: string}[]> }} deps.llm
 * @param {object} options
 * @returns {Promise<{ targets: object[], skipped: object[] }>}
 */
export async function discoverTargets(llm, options) {
  const catalogTimeoutMs = options.catalogTimeoutMs
  const wanted = Array.isArray(options.providers) && options.providers.length > 0
    ? options.providers.filter(isSubscriptionProvider)
    : SUBSCRIPTION_PROVIDERS

  // 用户在模型选择器里真正选中的那个模型优先：
  // "目录里第一个"只是 provider 的排序建议，未必是他实际在用的模型。
  const selected = new Map()
  for (const extra of Array.isArray(options.extraTargets) ? options.extraTargets : []) {
    if (extra === null || typeof extra !== 'object') continue
    if (typeof extra.provider !== 'string' || typeof extra.model !== 'string') continue
    if (!isSubscriptionProvider(extra.provider)) continue
    selected.set(extra.provider, extra.model)
  }

  let registered = []
  try {
    registered = llm.listProviders() ?? []
  } catch {
    registered = []
  }
  const registeredIds = new Set(registered.map(entry => entry.id))

  const targets = []
  const skipped = []
  for (const provider of wanted) {
    if (!registeredIds.has(provider)) {
      skipped.push({ provider, reason: 'not-registered' })
      continue
    }
    // 优先级：显式点名/config 钉死 > 当前模型选择 > 目录第一个。
    const override = options.models?.[provider]
    if (typeof override === 'string' && override.length > 0) {
      targets.push({ provider, model: override, label: providerLabel(provider), pinSource: 'config' })
      continue
    }
    const chosen = selected.get(provider)
    if (typeof chosen === 'string') {
      targets.push({ provider, model: chosen, label: providerLabel(provider), pinSource: 'selection' })
      continue
    }
    const models = await withTimeout(
      Promise.resolve().then(() => llm.listModels(provider)),
      catalogTimeoutMs,
    )
    if (models === undefined || models === null || models.length === 0) {
      skipped.push({ provider, reason: 'no-catalog' })
      continue
    }
    targets.push({
      provider,
      model: models[0].id,
      label: providerLabel(provider),
      pinSource: 'catalog-first',
    })
  }
  return { targets, skipped }
}

/**
 * 第二段：真探针。走一次最小模型请求，把结果折成一条 verdict。
 * @param {object} deps
 * @param {{ stream(options: object): AsyncIterable<object> }} deps.llm
 * @param {{ provider: string, model: string, label: string }} target
 * @param {number | { timeoutMs: number, cancel?: AbortSignal }} options
 *   超时毫秒数，或 `{ timeoutMs, cancel }`。`cancel` 用于"真实请求已经开始输出，
 *   探针没有存在意义了"的场景：中止它省 token。被 cancel 中止的结论标记
 *   `cancelled: true` 且不写缓存（它什么都没证明）。
 * @returns {Promise<object>} verdict
 */
export async function probeTarget(llm, target, options) {
  const timeoutMs = typeof options === 'number' ? options : options.timeoutMs
  const externalCancel = typeof options === 'number' ? undefined : options.cancel
  const reasoningEffort = typeof options === 'number' ? undefined : options.reasoningEffort
  const messages = [{ role: 'user', content: [{ type: 'text', text: PROBE_PROMPT }] }]
  PROBE_MESSAGES.add(messages)
  const controller = new AbortController()
  let timedOut = false
  let cancelled = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onCancel = () => {
    cancelled = true
    controller.abort()
  }
  if (externalCancel !== undefined) {
    if (externalCancel.aborted) onCancel()
    else externalCancel.addEventListener('abort', onCancel, { once: true })
  }
  const startedAt = Date.now()

  /** 统一的收尾构造。 */
  const finish = (patch) => {
    const verdict = {
      provider: target.provider,
      model: target.model,
      label: target.label,
      providerName: providerLabel(target.provider),
      checkedAt: Date.now(),
      ageMs: 0,
      fromCache: false,
      latencyMs: Date.now() - startedAt,
      code: null,
      definitive: false,
      message: '',
      effort: reasoningEffort,
      ...patch,
    }
    if (cancelled) {
      // 被真实请求抢先证明"可达"，探针中途放弃：这是成功信息，不是失败。
      verdict.status = 'unknown'
      verdict.code = 'ABORTED'
      verdict.cancelled = true
      verdict.message = '真实请求已开始输出，探针提前中止（省 token）'
    }
    verdict.definitive = verdict.status === 'unavailable' && isDefinitive(verdict.code)
    return verdict
  }

  try {
    let sawText = 0
    const stream = llm.stream({
      provider: target.provider,
      model: target.model,
      messages,
      signal: controller.signal,
      // 探针用最低思考档：省 token 的关键就在这里。取不到档位就整项不传。
      ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
    })
    for await (const chunk of stream) {
      if (chunk === null || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta') {
        if (typeof chunk.text === 'string') sawText += chunk.text.length
        continue
      }
      if (chunk.type !== 'finish') continue
      const reason = chunk.reason ?? {}
      if (reason.kind === 'error' || reason.kind === 'aborted') {
        const failure = reason.failure ?? {}
        const code = timedOut ? 'TIMEOUT' : (typeof failure.code === 'string' ? failure.code : 'UNKNOWN')
        return finish({
          status: 'unavailable',
          code,
          message: timedOut
            ? `探针在 ${timeoutMs}ms 内没有拿到结果`
            : (typeof failure.message === 'string' && failure.message.length > 0
              ? failure.message
              : describeCode(code)),
          httpStatus: typeof failure.status === 'number' ? failure.status : undefined,
          providerRetryAfterMs: typeof failure.providerRetryAfterMs === 'number'
            ? failure.providerRetryAfterMs
            : undefined,
        })
      }
      // stop / max-tokens / tool-calls 都算链路通。
      return finish({
        status: 'callable',
        code: null,
        message: sawText > 0 ? '探针成功返回' : '探针请求完成（无文本输出，但链路通）',
      })
    }
    // 流结束了却没有 finish：按"有输出就算通"处理，否则不确定。
    if (sawText > 0) return finish({ status: 'callable', code: null, message: '探针成功返回' })
    return finish({ status: 'unknown', code: 'STREAM_CLOSED', message: '流提前结束且没有终态，未能确认' })
  } catch (error) {
    const code = timedOut
      ? 'TIMEOUT'
      : (error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'UNKNOWN')
    const message = error !== null && typeof error === 'object' && typeof error.message === 'string'
      ? error.message
      : String(error)
    return finish({ status: 'unavailable', code, message })
  } finally {
    clearTimeout(timer)
    if (externalCancel !== undefined) externalCancel.removeEventListener('abort', onCancel)
    PROBE_MESSAGES.delete(messages)
  }
}

/**
 * 拿一个目标的结论：缓存优先，miss 才探。
 * @param {object} deps
 * @param {{ provider: string, model: string, label?: string }} target
 * @param {object} options `{ cache, force, timeoutMs, ttl?, cancel? }`
 *   `cancel`（AbortSignal）用于并发竞速：真实请求一出字就掐掉探针。
 * @returns {Promise<object>}
 */
export async function ensureVerdict(deps, target, options) {
  if (!options.force) {
    const cached = options.cache.get(target.provider, target.model)
    if (cached !== undefined) return cached
  }
  // 探针一律走该模型的最低思考档（省 token），取不到就按模型默认走。
  const reasoningEffort = await minimalEffort(deps.llm, target.provider, target.model, options.timeoutMs)
  const raw = await probeTarget(deps.llm, {
    provider: target.provider,
    model: target.model,
    label: target.label ?? providerLabel(target.provider),
  }, { timeoutMs: options.timeoutMs, cancel: options.cancel, reasoningEffort })

  // 被真实请求掐断的探针什么都没证明：不写缓存，也不当成结论。
  if (raw.cancelled === true) return raw

  const verdict = await resolveCacheUntil(raw, options.ttl ?? DEFAULT_TTL)
  options.cache.set(verdict)
  return verdict
}

/**
 * 跑一轮完整预检：发现目标 → 并发探针 → 汇总。
 * @param {object} deps
 * @param {object} options
 * @returns {Promise<{ verdicts: object[], skipped: object[], summary: object, checkedAt: number }>}
 */
export async function preflightAll(deps, options) {
  if (options.force) options.cache.clear()
  const discovered = await discoverTargets(deps.llm, options)
  const verdicts = await Promise.all(discovered.targets.map(target => ensureVerdict(deps, target, options)))
  const callable = verdicts.filter(verdict => verdict.status === 'callable').length
  const unavailable = verdicts.filter(verdict => verdict.status === 'unavailable').length
  const unknown = verdicts.filter(verdict => verdict.status === 'unknown').length
  return {
    checkedAt: Date.now(),
    verdicts,
    skipped: discovered.skipped,
    selected: Array.isArray(options.extraTargets) ? options.extraTargets : [],
    summary: {
      total: verdicts.length,
      callable,
      unavailable,
      unknown,
      blocking: verdicts.filter(verdict => verdict.definitive).length,
    },
  }
}

/** 把一批 verdict 压成一段给模型/人读的中文摘要。 */
export function summarize(result) {
  const lines = []
  for (const verdict of result.verdicts) {
    const ageNote = verdict.fromCache ? `（缓存，${formatAge(verdict.ageMs)}前）` : ''
    const head = verdict.status === 'callable'
      ? '可调用'
      : verdict.status === 'unavailable' ? '不可调用' : '不确定'
    // 恢复时间有两种来源，语义不同，必须分开说：
    // quota 窗口 = 订阅插件记录的真实重置时刻；provider hint = provider/池子当场给的等待量。
    let recovery = ''
    if (typeof verdict.quotaResetsAt === 'number' && verdict.quotaResetsAt > verdict.checkedAt) {
      const observed = verdict.quotaObservedAt > 0 ? `，窗口数据观测于 ${formatAge(verdict.checkedAt - verdict.quotaObservedAt)}前` : ''
      recovery = `（配额窗口 ${new Date(verdict.quotaResetsAt).toLocaleString()} 重开${observed}）`
    } else if (typeof verdict.providerRetryAfterMs === 'number' && verdict.providerRetryAfterMs > 0) {
      recovery = `（provider 报约 ${formatAge(verdict.providerRetryAfterMs)}后恢复）`
    } else if (verdict.ttlBasis === 'quota-fallback') {
      recovery = '（未读到配额窗口，按 6 小时兜底）'
    }
    const reason = verdict.code === null ? '' : ` · ${verdict.code}${recovery}：${verdict.message}`
    // 探针档位要如实标出来：用户明确要求用最低思考档，他也该能验证这一点。
    const effortNote = typeof verdict.effort === 'string' && verdict.effort.length > 0
      ? `（探针档位 ${verdict.effort}）`
      : '（探针按模型默认档）'
    lines.push(`${verdict.providerName}/${verdict.model}：${head}${effortNote}${reason}${ageNote}`)
  }
  for (const skip of result.skipped) {
    lines.push(`${providerLabel(skip.provider)}：未纳入（${skip.reason === 'not-registered' ? '未注册该路由' : '没有可用目录/未登录'}）`)
  }
  if (lines.length === 0) lines.push('没有可预检的订阅型模型：可能一个都没登录。')
  return lines.join('\n')
}

/** 毫秒 → 人话时长。 */
export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.round(minutes / 60)
  return `${hours} 小时`
}
