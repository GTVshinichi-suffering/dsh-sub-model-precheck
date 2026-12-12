/**
 * DSH 兼容接缝（compatibility seam）—— 全插件唯一允许直接 import @deepseek-ai/* 的文件。
 *
 * ============================================================================
 * 这是给"将来的我"看的第一份文件。DSH 破坏性更新导致插件加载失败时：
 *   1. 只改这一个文件。index.js / preflight.js / client.js 不许出现 @deepseek-ai 字样。
 *   2. 按下面 DSH_API 表逐行核对官方当前导出，先跑 `node --check` 再装。
 *   3. 每个接缝都有"探测 + 回退"：拿不到就降级，而不是让整个 profile 启动失败。
 *
 * 为什么必须集中在这一处（血泪理由，抄自 dsh-plugin-subscriptions 的 compat.js）：
 * ESM 的具名导入是"链接期"解析——`import { Foo } from '...'` 在模块执行前就炸，
 * 一旦 DSH 改了个导出名，整个 profile 起不来，连报错面板都进不去。
 * 所以这里一律用 `import * as ns`（命名空间导入永不链接失败），
 * 再在运行时按名字找，找不到给回退实现。
 * ============================================================================
 */

import * as llmNs from '@deepseek-ai/dsh-llm'
import * as toolsNs from '@deepseek-ai/dsh-tools'

/**
 * 本插件真实依赖的 DSH 表面。
 * `verified` 是本文件写死时的运行版本；升级 DSH 后先看这张表。
 * 每行格式：导出名 → 用途 → 缺失时的降级行为（null 表示"必须存在，缺了就报错而非静默降级"）。
 */
export const DSH_API = Object.freeze({
  /** 运行时验证过的 DSH 版本。cordis_inspect Runtime.getVersion 得到。 */
  verifiedAgainst: '0.3.0-rc.1',
  /** 接缝清单。改 DSH 时照着这张表逐条核。 */
  surface: Object.freeze([
    Object.freeze({
      pkg: '@deepseek-ai/dsh-llm',
      export: 'LlmError',
      usedFor: '拦截时抛出/构造结构化失败（带 code/status/providerRetryAfterMs）',
      fallback: '用本文件的 CompatLlmError 顶替：消息与 code 保留，仅失去 HarnessError 的继承关系',
    }),
    Object.freeze({
      pkg: '@deepseek-ai/dsh-llm',
      export: 'LLM_FAILURE_CODES',
      usedFor: '判断一个失败码是否"确定性不可用"（见 preflight.js DEFINITIVE_CODES）',
      fallback: '用本文件内置的 CODES_SNAPSHOT 快照；未知码一律当"不确定"处理，绝不误判为可用',
    }),
    Object.freeze({
      pkg: '@deepseek-ai/dsh-tools',
      export: 'defineTool',
      usedFor: '构造 model_preflight 工具定义（补全 output.render 等默认值）',
      fallback: '用本地 identity 兜底并把 output.render 补上；工具仍注册，展示略朴素',
    }),
  ]),
})

/**
 * 内置的失败码快照：仅当 DSH 不再导出 LLM_FAILURE_CODES 时用于兜底。
 * 与 DSH 0.3.0-rc.1 的 LLM_FAILURE_CODES 对齐；多出来的码无害（分类表才是权威）。
 */
export const CODES_SNAPSHOT = Object.freeze([
  'ABORTED', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'AUTH',
  'CLIENT_UPGRADE_REQUIRED', 'CONTENT_REFUSED', 'CONTEXT_WINDOW_EXCEEDED', 'DISCOVERY_FAILED',
  'DISCOVERY_UNSUPPORTED', 'EMPTY_RESPONSE', 'FILES_API', 'IMAGE_OFFLOAD_REQUIRED',
  'INVALID_CREDENTIAL', 'INVALID_MODEL_REASONING', 'INVALID_REQUEST', 'INVALID_RESPONSE',
  'MISSING_CREDENTIAL', 'MODEL_UNSUPPORTED', 'NO_ADAPTER', 'NO_CREDENTIAL_STORE', 'NO_DISCOVERY',
  'PI_AI_ERROR', 'QUOTA', 'RATE_LIMIT', 'REQUEST_EXTENSION', 'REQUEST_HEADERS', 'SERVER',
  'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT', 'UNKNOWN', 'UNKNOWN_MODEL', 'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION', 'UNSUPPORTED_REASONING_EFFORT',
])

/** DSH 当前实际导出的失败码（拿不到就用快照）。 */
export function failureCodes() {
  const live = llmNs.LLM_FAILURE_CODES
  if (live !== null && typeof live === 'object') return Object.keys(live)
  return CODES_SNAPSHOT
}

/**
 * 兜底错误类型：DSH 的 LlmError 不存在时使用。
 * 保持 `.code` / `.message` 可读，让上层分类逻辑不依赖具体类。
 */
export class CompatLlmError extends Error {
  constructor(message, code = 'UNKNOWN', options) {
    super(message, options)
    this.name = 'LlmError'
    this.code = code
  }
}

/** DSH 的 LlmError；缺失时用本地兜底。 */
export const LlmError = typeof llmNs.LlmError === 'function' ? llmNs.LlmError : CompatLlmError

/** 构造一个结构化失败：优先真 LlmError，失败就退到普通 Error（绝不因为接口变形而抛错）。 */
export function makeLlmError(message, code, extra) {
  const Ctor = LlmError
  try {
    const error = new Ctor(message, code)
    if (extra !== undefined && error !== null && typeof error === 'object') {
      for (const [key, value] of Object.entries(extra)) {
        if (value !== undefined) error[key] = value
      }
    }
    return error
  } catch {
    const error = new CompatLlmError(message, code)
    return error
  }
}

/** defineTool 的本地兜底：只补 output.render，其它字段原样透传。 */
function fallbackDefineTool(options) {
  const output = options.output ?? {}
  return {
    ...options,
    output: {
      ...output,
      render: output.render ?? ((_args, value) => [{ type: 'text', text: JSON.stringify(value) }]),
    },
  }
}

/** DSH 的 defineTool；缺失时用本地兜底。 */
export const defineTool = typeof toolsNs.defineTool === 'function' ? toolsNs.defineTool : fallbackDefineTool

/**
 * 一次表面自检：给面板、工具输出和 DETAIL 文档共用。
 * 不抛错——任何一项消失都只是降级，不是崩溃。
 * @returns {{ verifiedAgainst: string, missing: string[], degraded: boolean }}
 */
export function inspectSurface() {
  const missing = []
  if (typeof llmNs.LlmError !== 'function') missing.push('dsh-llm.LlmError')
  if (llmNs.LLM_FAILURE_CODES === undefined) missing.push('dsh-llm.LLM_FAILURE_CODES')
  if (typeof toolsNs.defineTool !== 'function') missing.push('dsh-tools.defineTool')
  return { verifiedAgainst: DSH_API.verifiedAgainst, missing, degraded: missing.length > 0 }
}
