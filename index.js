/**
 * dsh-sub-model-precheck —— 在真正调用订阅型模型之前，先问明"现在能不能调"。
 *
 * 三条出口（用户选的口径）：
 *   1. model_preflight 工具：Agent 可主动查，也能被对话里要求"先查再干"。
 *   2. llm/stream 拦截：真实请求路过时按缓存/探针结论决定放行还是短路，短路用协议自带的
 *      `finish(kind:'error')` 块，绝不向运行时抛异常（抛异常会打穿整条链）。
 *   3. sub-model-precheck.status RPC：给 Web 面板读最近结论（没有 connection 服务时自动跳过）。
 *
 * 所有 @deepseek-ai/* 的依赖都集中在 compat.js —— 这份文件里没有一行 DSH 导入。
 */

import { defineTool, LlmError, inspectSurface } from './compat.js'
import {
  VerdictCache,
  discoverTargets,
  ensureVerdict,
  formatAge,
  isProbeRequest,
  isSubscriptionProvider,
  preflightAll,
  providerLabel,
  summarize,
} from './preflight.js'

export const name = 'sub-model-precheck'

/** 需要 DSH 提供的两个服务。 */
export const inject = ['tools', 'llm']

/** 拦截模式：off 完全不拦；auto 缓存优先、miss 时探一次；block 只认缓存、绝不主动探。 */
const INTERCEPT_MODES = Object.freeze(['off', 'auto', 'block'])

/**
 * 短路时使用的失败码。
 *
 * 这里**故意**不用探针拿到的原始码（SERVER / RATE_LIMIT / …）：
 * 那些码在 DSH 默认重试策略里是可重试的（normal 模式最多 5 次指数退避），
 * 沿用它们等于自己给自己放行 5 轮重试——恰好是要避免的浪费时间。
 * 用一个不在任何默认可重试表里的自有码，短路才真的止步。
 * 原始码与原因写进 message，信息不丢。
 */
export const PREFLIGHT_BLOCKED_CODE = 'PREFLIGHT_UNAVAILABLE'

/**
 * 把 patch 里的原始 config 归一化成带默认值的配置。
 * 不做 schemastery 校验：个人插件宁可少一层可能因 DSH 版本变形的依赖。
 * @param {unknown} raw
 */
export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const intercept = source.intercept !== null && typeof source.intercept === 'object' ? source.intercept : {}
  const probe = source.probe !== null && typeof source.probe === 'object' ? source.probe : {}
  const cache = source.cache !== null && typeof source.cache === 'object' ? source.cache : {}

  const number = (value, fallback, min) => (
    typeof value === 'number' && Number.isFinite(value) && value >= min ? value : fallback
  )
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)

  const mode = INTERCEPT_MODES.includes(intercept.mode) ? intercept.mode : 'auto'

  return {
    intercept: {
      mode,
      probeOnMiss: bool(intercept.probeOnMiss, true),
      // 6 秒：拦截路径是"用户正在等"的路径，超时就要立刻放行，不许拖住真实请求。
      timeoutMs: number(intercept.timeoutMs, 6_000, 1_000),
    },
    probe: {
      timeoutMs: number(probe.timeoutMs, 20_000, 1_000),
      catalogTimeoutMs: number(probe.catalogTimeoutMs, 8_000, 500),
    },
    cache: {
      successTtlMs: number(cache.successTtlMs, 20 * 60_000, 1_000),
      failureTtlMs: number(cache.failureTtlMs, 20 * 60_000, 1_000),
    },
    models: {
      ...(source.models !== null && typeof source.models === 'object' ? source.models : {}),
    },
    providers: Array.isArray(source.providers) ? source.providers.filter(p => typeof p === 'string') : [],
    exposeRpc: bool(source.exposeRpc, true),
  }
}

/** 把一条 verdict 投影成工具输出的固定形状（schema 里声明的字段就是全部字段）。 */
function projectVerdict(verdict) {
  return {
    provider: String(verdict.provider),
    model: String(verdict.model),
    providerName: String(verdict.providerName ?? providerLabel(verdict.provider)),
    status: String(verdict.status),
    code: verdict.code === null || verdict.code === undefined ? '' : String(verdict.code),
    message: verdict.message === null || verdict.message === undefined ? '' : String(verdict.message),
    definitive: verdict.definitive === true,
    ageMs: Number.isFinite(verdict.ageMs) ? verdict.ageMs : 0,
    fromCache: verdict.fromCache === true,
    latencyMs: Number.isFinite(verdict.latencyMs) ? verdict.latencyMs : 0,
    // 下面四个字段是面板/工具展示"什么时候会恢复"的依据。
    // 早期版本漏了它们，导致药丸与面板都显示不出恢复时间——别再删。
    quotaResetsAt: Number.isFinite(verdict.quotaResetsAt) ? verdict.quotaResetsAt : 0,
    quotaObservedAt: Number.isFinite(verdict.quotaObservedAt) ? verdict.quotaObservedAt : 0,
    providerRetryAfterMs: Number.isFinite(verdict.providerRetryAfterMs) ? verdict.providerRetryAfterMs : 0,
    ttlBasis: typeof verdict.ttlBasis === 'string' ? verdict.ttlBasis : '',
  }
}

/**
 * 读当前默认模型选择（模型选择器里选中的那个），作为预检的优先目标。
 * 拿不到就返回空数组——预检退化成"目录第一个"，不报错。
 * `agentDefaultModel` 是可选的：不在组合里时 ctx.get 返回 undefined。
 * @param {object} ctx
 * @returns {{ provider: string, model: string }[]}
 */
function selectedTargets(ctx) {
  try {
    const service = ctx.get('agentDefaultModel')
    const selection = service?.currentSelection?.()
    if (selection === null || typeof selection !== 'object') return []
    if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return []
    return [{ provider: selection.provider, model: selection.model }]
  } catch {
    return []
  }
}

/**
 * 构造 model_preflight 工具定义。
 * @param {() => { llm: object, cache: VerdictCache, config: object }} runtime
 */
function createTool(runtime) {
  const surface = inspectSurface()
  return defineTool({
    name: 'model_preflight',
    host: 'independent',
    description:
      'Check whether the subscription-backed models (ChatGPT/Codex, Claude, Grok, Copilot, Google AI Ultra) '
      + 'can be called right now, before spending a real request on them. '
      + 'Runs a local check first and then one minimal live probe per model; a probe costs only a few tokens. '
      + 'Results are cached for 20 minutes per model, and every result states how old its verdict is.',
    parameters: {
      force: {
        type: 'boolean',
        description: 'Ignore the cached verdict and probe again right now. Use it when a cached verdict looks stale, '
          + 'for example after the provider reportedly recovered.',
      },
      providers: {
        type: 'array',
        items: { type: 'string' },
        description: 'Limit the check to these provider ids (codex, claude, grok, copilot, google-ai-ultra). '
          + 'Omit to check every logged-in subscription provider.',
      },
      model: {
        type: 'string',
        description: 'Probe exactly this model id instead of the provider\'s selected/first model. '
          + 'Requires exactly one entry in `providers`, which names the provider it belongs to.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          checkedAt: { type: 'number', required: true },
          summary: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              total: { type: 'integer', required: true },
              callable: { type: 'integer', required: true },
              unavailable: { type: 'integer', required: true },
              unknown: { type: 'integer', required: true },
              blocking: { type: 'integer', required: true },
            },
          },
          verdicts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                provider: { type: 'string', required: true },
                model: { type: 'string', required: true },
                providerName: { type: 'string', required: true },
                status: { type: 'string', required: true },
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
                definitive: { type: 'boolean', required: true },
                ageMs: { type: 'number', required: true },
                fromCache: { type: 'boolean', required: true },
                latencyMs: { type: 'number', required: true },
                quotaResetsAt: { type: 'number', required: true },
                quotaObservedAt: { type: 'number', required: true },
                providerRetryAfterMs: { type: 'number', required: true },
                ttlBasis: { type: 'string', required: true },
              },
            },
          },
          skipped: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                provider: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, _exec) {
      const { llm, cache, config } = runtime()
      const limited = Array.isArray(args?.providers) ? args.providers : config.providers
      const models = { ...config.models }
      if (typeof args?.model === 'string' && args.model.length > 0) {
        if (!Array.isArray(limited) || limited.length !== 1) {
          throw new Error('model 需要与恰好一个 providers 一起给出，用来指明它属于哪个 provider')
        }
        models[limited[0]] = args.model
      }
      const result = await preflightAll(
        { llm },
        {
          cache,
          force: args?.force === true,
          providers: limited,
          models,
          extraTargets: runtime().selected,
          timeoutMs: config.probe.timeoutMs,
          catalogTimeoutMs: config.probe.catalogTimeoutMs,
          ttl: config.cache,
        },
      )
      const verdicts = result.verdicts.map(projectVerdict)
      const selection = result.selected.length > 0
        ? result.selected.map(entry => `${entry.provider}/${entry.model}`).join('、')
        : '未读到（按各 provider 目录里的第一个模型预检）'
      const providers = [...new Set(result.verdicts.map(verdict => verdict.provider))]
      const guard = providers.length === 0
        ? ''
        : '\n拦截能力：' + providers
          .map(provider => `${provider} ${retriesEverything(llm, provider) ? '重试策略 always —— 拦不住，只报告' : '可拦'}`)
          .join('；')
      const text = summarize(result) + `\n当前模型选择：${selection}` + guard
      void surface
      return {
        checkedAt: result.checkedAt,
        summary: result.summary,
        verdicts,
        skipped: result.skipped.map(skip => ({ provider: String(skip.provider), reason: String(skip.reason) })),
        text,
      }
    },
  })
}

/**
 * 构造一条"已确认不可调用"的短路流：只吐一个 finish 块。
 * 走协议自带的终态，而不是抛异常——抛异常会绕过运行时的失败归一化。
 */
function blockedStream(verdict) {
  const age = formatAge(verdict.ageMs)
  const original = verdict.code === null || verdict.code === undefined ? 'UNKNOWN' : String(verdict.code)
  const prefix = verdict.fromCache ? `已在 ${age}前确认` : '刚刚确认'
  const recovery = typeof verdict.providerRetryAfterMs === 'number' && verdict.providerRetryAfterMs > 0
    ? ` 预计 ${formatAge(verdict.providerRetryAfterMs)}后恢复。`
    : ''
  return (async function* blocked() {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: PREFLIGHT_BLOCKED_CODE,
          message: `[sub-model-precheck] ${prefix} ${verdict.providerName}/${verdict.model} 当前不可调用：${verdict.message}。${recovery}`
            + `（原始失败码 ${original}）`
            + ' 本次真实请求已跳过，以免把时间花在一次注定失败的调用上。'
            + ' 想立刻重探请调用 model_preflight(force=true)；想彻底关掉拦截请在插件配置里把 intercept.mode 设为 off。',
        },
      },
    }
  })()
}

/**
 * 该 provider 的重试策略是否"无论如何都重试"。
 * 那种模式下，任何失败都会被 `agent/request-error` 无限重试，
 * 我们产出的短路结论根本止不住——所以宁可不拦，也不要做无用功。
 * providerRetryPolicy 属于 DSH 的 llm 服务；拿不到或抛错一律按"可拦"处理。
 * @param {object} llm
 * @param {string} provider
 * @returns {boolean}
 */
function retriesEverything(llm, provider) {
  try {
    const policy = llm.providerRetryPolicy?.(provider)
    return policy !== null && typeof policy === 'object' && policy.mode === 'always'
  } catch {
    return false
  }
}

/**
 * 构造 llm/stream 拦截器。
 * @param {() => { llm: object, cache: VerdictCache, config: object }} runtime
 */
function createInterceptor(runtime) {
  return (options, next) => {
    const { llm, cache, config } = runtime()
    if (config.intercept.mode === 'off') return next()
    // 探针自己也会路过这里：放过，否则无限递归。
    if (isProbeRequest(options)) return next()
    if (options === null || typeof options !== 'object') return next()

    const provider = options.provider
    const model = options.model
    if (typeof provider !== 'string' || typeof model !== 'string') return next()
    // 只管订阅型 provider。
    // 实测踩过：不加这道闸，deepseek-account 的每个请求也会被探一次，
    // 等于每次缓存失效都白跑一次重复请求——正好是要避免的浪费。
    if (!isSubscriptionProvider(provider)) return next()

    const cached = cache.get(provider, model)
    if (cached !== undefined) {
      // 只拦"确定性不可用"。不确定的结论一律放行：错拦一次真实调用比多花一次探针伤得多。
      if (!cached.definitive) return next()
      // always 重试模式下拦不住任何东西，别装样子。
      if (retriesEverything(llm, provider)) return next()
      return blockedStream(cached)
    }
    // 没有缓存。block 模式绝不主动探（零延迟优先），auto 模式探一次再定。
    if (config.intercept.mode !== 'auto' || !config.intercept.probeOnMiss) return next()
    // 拦不住的 provider 不必为它烧探针。
    if (retriesEverything(llm, provider)) return next()

    const target = { provider, model, label: providerLabel(provider) }
    /**
     * 并发竞速（用户 2026-12-13 定的口径）：
     * - 探针先报"确定性不可用" ⇒ 短路真实请求（省时间）
     * - 真实请求先开始出字      ⇒ 掐掉探针（省 token）
     * - 谁也没抢先              ⇒ 真实请求照常走，探针在后台自然结束并写缓存
     * 这样"探测成本"从"用户等待"变成"后台顺带"。
     */
    return (async function* raced() {
      const cancel = new AbortController()
      let settled = false
      let outcome
      const probe = ensureVerdict({ llm }, target, {
        cache,
        force: false,
        timeoutMs: config.intercept.timeoutMs,
        ttl: config.cache,
        cancel: cancel.signal,
      }).then(
        (verdict) => { settled = true; outcome = verdict },
        () => { settled = true; outcome = undefined },
      )

      const real = next()[Symbol.asyncIterator]()
      // 只拉一次：竞速复用同一个 pending，否则会把首块吃掉。
      let pending = real.next()
      pending.catch(() => {})

      let first
      while (first === undefined) {
        if (settled) {
          first = { kind: 'chunk', result: await pending }
          break
        }
        const winner = await Promise.race([
          pending.then(
            result => ({ kind: 'chunk', result }),
            error => ({ kind: 'thrown', error }),
          ),
          probe.then(() => ({ kind: 'probe' })),
        ])
        if (winner.kind === 'probe') {
          if (outcome !== undefined && outcome.definitive === true) {
            cancel.abort()
            try { await real.return?.() } catch { /* 关闭失败不影响短路结论 */ }
            yield* blockedStream(outcome)
            return
          }
          continue
        }
        first = winner
        break
      }

      // 真实请求先动：探针没有再跑的必要，掐掉省 token。
      cancel.abort()

      if (first.kind === 'thrown') throw first.error
      if (first.result.done === true) return
      yield first.result.value
      while (true) {
        const step = await real.next()
        if (step.done === true) return
        yield step.value
      }
    })()
  }
}

/**
 * 注册 connection 上的 `/api/sub-model-precheck.status` 只读端点，供 Web 面板读取结论。
 * 没有 connection 服务（headless 组合）时静默跳过。
 * 信封格式与 DSH 的 rpc.call 一致：client-request → server-response。
 */
function installRpc(ctx, runtime) {
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = connectionCtx.get('connection')
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return

    const methods = {
      /** 只读：把缓存里的结论交给面板。 */
      'sub-model-precheck.status': async () => {
        const { cache, config } = runtime()
        return {
          // 只回订阅型的行：早期版本曾在缓存里留下非订阅 provider 的记录，
          // 那些既不相关也会让人误读。
          verdicts: cache.list()
            .filter(verdict => isSubscriptionProvider(verdict.provider))
            .map(projectVerdict),
          mode: config.intercept.mode,
          successTtlMs: config.cache.successTtlMs,
          failureTtlMs: config.cache.failureTtlMs,
          surface: inspectSurface(),
        }
      },
      /** 主动检查：与 model_preflight 工具共用 preflightAll，不复制逻辑。 */
      'sub-model-precheck.check': async (payload) => {
        const { llm, cache, config, selected } = runtime()
        // 药丸只关心"当前这一个模型"，所以支持定点检查；不带 provider 时退回全量。
        const targetProvider = typeof payload?.provider === 'string' ? payload.provider : undefined
        const targetModel = typeof payload?.model === 'string' ? payload.model : undefined
        const pinned = targetProvider !== undefined && targetModel !== undefined
        const models = { ...config.models }
        if (pinned) models[targetProvider] = targetModel
        const result = await preflightAll(
          { llm },
          {
            cache,
            force: payload?.force === true,
            providers: pinned ? [targetProvider] : config.providers,
            models,
            extraTargets: pinned ? [] : selected,
            timeoutMs: config.probe.timeoutMs,
            catalogTimeoutMs: config.probe.catalogTimeoutMs,
            ttl: config.cache,
          },
        )
        return {
          checkedAt: result.checkedAt,
          summary: result.summary,
          verdicts: result.verdicts.map(projectVerdict),
          text: summarize(result),
        }
      },
    }

    for (const [method, handler] of Object.entries(methods)) {
      connectionCtx.effect(() => register({
        path: `/api/${method}`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body
          try {
            body = await request.json()
          } catch {
            return new Response('body is not JSON', { status: 400 })
          }
          const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : 'invalid-request'
          const respond = (result) => Response.json({ type: 'server-response', rpcId, result })
          if (body?.type !== 'client-request' || body?.method !== method) {
            return respond({
              ok: false,
              error: { code: 'gateway/bad-request', message: 'invalid client-request envelope', details: {} },
            })
          }
          try {
            return respond({ ok: true, value: await handler(body.payload) })
          } catch (error) {
            return respond({
              ok: false,
              error: {
                code: 'internal',
                message: error instanceof Error ? error.message : String(error),
                details: {},
              },
            })
          }
        },
      }), `sub-model-precheck: /api/${method}`)
    }
  })
}

/**
 * 插件入口。
 * @param {object} ctx Cordis 上下文
 * @param {unknown} rawConfig patch 里的 config
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const cache = new VerdictCache({ successTtlMs: config.cache.successTtlMs, failureTtlMs: config.cache.failureTtlMs })
  const runtime = () => ({ llm: ctx.llm, cache, config, selected: selectedTargets(ctx) })

  // 「保留 model_preflight 工具」这一段用户当时没完全读懂（两个入口同一逻辑，表述不清）。
  // 保留意见与三种改法见 docs/HANDOFF.md 第 3.1 节；要砍掉就删这一行 + createTool 函数。
  ctx.effect(() => ctx.tools.register(createTool(runtime)), 'sub-model-precheck: model_preflight tool')
  ctx.on('llm/stream', createInterceptor(runtime))

  if (config.exposeRpc) installRpc(ctx, runtime)

  const surface = inspectSurface()
  if (surface.degraded) {
    ctx.logger?.warn?.(
      `sub-model-precheck: DSH 接缝降级，缺失 ${surface.missing.join(', ')}；`
      + `按 compat.js 的 DSH_API 表核对（验证版本 ${surface.verifiedAgainst}）`,
    )
  }
}

export { LlmError }
