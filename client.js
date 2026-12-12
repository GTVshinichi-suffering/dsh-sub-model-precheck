/**
 * Web 端。两处 UI，共用同一个 host 端点：
 *   1. 输入框右侧 `conversation.input.right` 一颗状态灯（用户 2026-12-13 定的形态）：
 *      当前会话模型不是订阅型 → 完全不存在；是订阅型 → 先灰"检测中"，几秒内变绿/红。
 *      点开看具体失败原因 + 手动重测。**不进入正文 Session**。
 *   2. 设置 → 模型预检：全量详情面板。
 *
 * 这是"手写、免构建"的客户端模块格式（与 templates/decoration/client.js 同款）：
 * window.__ModuleLoader__.load 注册惰性工厂，React 从浏览器模块表 require 进来。
 * 所以这里不许出现 import 语句，也不许出现 @deepseek-ai/* 路径。
 */
window.__ModuleLoader__.load({
  id: 'dsh-sub-model-precheck',
  factory(require) {
    const react = require('react')
    // 模块表可能给命名空间也可能给 React 本体，两种形态都兜住。
    const React = react.default ?? react
    const h = React.createElement

    const NS = 'sub-model-precheck'

    /**
     * 订阅型 provider id —— 必须与 host 侧 preflight.js 的 SUBSCRIPTION_PROVIDERS 保持一致。
     * 客户端模块不能 import host 模块，所以这里是唯一一处手抄，改一处要改两处。
     */
    const SUBSCRIPTION_PROVIDERS = ['codex', 'claude', 'grok', 'copilot', 'google-ai-ultra']

    const DICT = {
      zh: {
        nav: '模型预检',
        reachable: '可达',
        unreachable: '不可达',
        checking: '检测中',
        check: '重测',
        expand: '查看详情',
        empty: '还没有结论。点「重测」跑一次，或在对话里让我调用 model_preflight。',
        failed: '读取失败',
        callable: '可调用',
        unknown: '不确定',
        ago: '前',
        cached: '缓存',
        mode: '拦截模式',
        window: '配额窗口重开',
        fallback: '未读到配额窗口，按 6 小时兜底',
        hint: 'provider 报恢复时间',
      },
      en: {
        nav: 'Model preflight',
        reachable: 'Reachable',
        unreachable: 'Unreachable',
        checking: 'Checking',
        check: 'Re-check',
        expand: 'Details',
        empty: 'No verdict yet. Press "Re-check", or ask the agent to run model_preflight.',
        failed: 'Failed',
        callable: 'Callable',
        unknown: 'Unknown',
        ago: 'ago',
        cached: 'cached',
        mode: 'Interception',
        window: 'quota window reopens',
        fallback: 'no quota window found, 6h fallback',
        hint: 'provider reports recovery',
      },
    }

    /** 状态色。只用饱和状态色，明暗主题都可读。 */
    const TONE = {
      callable: '#22a06b',
      unavailable: '#d9534f',
      unknown: '#c99a2e',
      none: 'rgba(127,127,127,0.65)',
    }

    /** 毫秒 → 人话。 */
    function humanAge(ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '?'
      const s = Math.round(ms / 1000)
      if (s < 60) return s + 's'
      const m = Math.round(s / 60)
      if (m < 60) return m + 'm'
      return Math.round(m / 60) + 'h'
    }

    /** 一条 verdict 的恢复/时限说明。两种来源语义不同，必须分开说。 */
    function recoveryNote(verdict, t) {
      if (typeof verdict.quotaResetsAt === 'number' && verdict.quotaResetsAt > 0) {
        const when = new Date(verdict.quotaResetsAt).toLocaleString()
        const observed = verdict.quotaObservedAt > 0
          ? ' · ' + t('cached') + ' ' + humanAge(Date.now() - verdict.quotaObservedAt) + ' ' + t('ago')
          : ''
        return t('window') + ': ' + when + observed
      }
      if (verdict.ttlBasis === 'quota-fallback') return t('fallback')
      if (typeof verdict.providerRetryAfterMs === 'number' && verdict.providerRetryAfterMs > 0) {
        return t('hint') + ': ' + humanAge(verdict.providerRetryAfterMs)
      }
      return ''
    }

    /** 状态 → 灯泡颜色与文案键。 */
    function labelOf(phase, verdict, t) {
      if (phase === 'checking') return { text: t('checking'), tone: TONE.unknown }
      if (verdict === null || verdict === undefined) return { text: t('checking'), tone: TONE.unknown }
      if (verdict.status === 'callable') return { text: t('reachable'), tone: TONE.callable }
      if (verdict.status === 'unavailable') return { text: t('unreachable'), tone: TONE.unavailable }
      return { text: t('unknown'), tone: TONE.unknown }
    }

    /** 调一个 host 端点并解包。失败抛 Error。 */
    async function call(rpc, method, payload) {
      const result = await rpc.call('/api', method, payload)
      if (!result || result.ok !== true) {
        const message = result && result.error && result.error.message
        throw new Error(message || 'rpc failed')
      }
      return result.value
    }

    /** 系统色画浮层：不猜主题变量名，明暗主题都能读。 */
    const PANEL_STYLE = {
      position: 'fixed',
      zIndex: 2147483000,
      width: 320,
      maxHeight: '50vh',
      overflow: 'auto',
      padding: '10px 12px',
      borderRadius: 10,
      border: '1px solid rgba(127,127,127,0.35)',
      background: 'Canvas',
      color: 'CanvasText',
      boxShadow: '0 8px 28px rgba(0,0,0,0.28)',
      fontSize: 12,
      lineHeight: 1.5,
    }

    // ────────────────────────────────────────────────────────────────
    // 输入框右侧的状态灯
    // ────────────────────────────────────────────────────────────────
    function StatusPill(props) {
      const { store, rpc, t } = props
      const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      const current = snapshot && snapshot.current ? snapshot.current : null
      const provider = current ? current.provider : undefined
      const model = current ? current.model : undefined
      const isSubscription = typeof provider === 'string' && SUBSCRIPTION_PROVIDERS.indexOf(provider) >= 0

      const [verdict, setVerdict] = React.useState(null)
      const [phase, setPhase] = React.useState('checking')
      const [open, setOpen] = React.useState(false)
      const [anchor, setAnchor] = React.useState(null)
      const alive = React.useRef(true)
      React.useEffect(() => () => { alive.current = false }, [])

      /** 拉取该模型的结论；没有就现探一次。 */
      const load = React.useCallback((force) => {
        if (!isSubscription) return
        setPhase('checking')
        call(rpc, 'sub-model-precheck.check', { provider, model, force: force === true })
          .then((value) => {
            if (!alive.current) return
            const list = (value && value.verdicts) || []
            const hit = list.find(entry => entry.provider === provider && entry.model === model)
            setVerdict(hit || null)
            setPhase('idle')
          })
          .catch(() => {
            if (!alive.current) return
            setVerdict(null)
            setPhase('error')
          })
      }, [rpc, provider, model, isSubscription])

      // 模型一变就重置成灰色，然后自动探一次（用户口径：先灰再变色）。
      React.useEffect(() => {
        setVerdict(null)
        setOpen(false)
        if (isSubscription) load(false)
        else setPhase('idle')
      }, [isSubscription, provider, model, load])

      // 点开时关掉外部点击。
      React.useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          if (event.target && event.target.closest && event.target.closest('[data-sub-model-precheck]')) return
          setOpen(false)
        }
        document.addEventListener('mousedown', onDown, true)
        return () => document.removeEventListener('mousedown', onDown, true)
      }, [open])

      if (!isSubscription) return null

      const look = labelOf(phase, verdict, t)
      const title = verdict && verdict.message ? verdict.message : look.text

      const toggle = (event) => {
        if (open) { setOpen(false); return }
        const rect = event.currentTarget.getBoundingClientRect()
        setAnchor({ right: Math.max(8, window.innerWidth - rect.right), bottom: Math.max(8, window.innerHeight - rect.top + 6) })
        setOpen(true)
      }

      const recovery = verdict ? recoveryNote(verdict, t) : ''

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          'data-sub-model-precheck': 'pill',
          onClick: toggle,
          title,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 9px 3px 7px',
            borderRadius: 999,
            border: '1px solid rgba(127,127,127,0.35)',
            background: 'transparent',
            color: 'inherit',
            fontSize: 12,
            lineHeight: '18px',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          },
        },
        h('span', {
          style: {
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: look.tone,
            boxShadow: phase === 'checking' ? '0 0 0 2px rgba(201,154,46,0.25)' : 'none',
            flex: '0 0 auto',
          },
        }),
        h('span', null, look.text)),
        open ? h('div', {
          'data-sub-model-precheck': 'panel',
          style: Object.assign({}, PANEL_STYLE, { right: anchor ? anchor.right : 8, bottom: anchor ? anchor.bottom : 8 }),
        },
        h('div', { style: { fontWeight: 600, marginBottom: 4 } }, (verdict && verdict.providerName ? verdict.providerName : provider) + ' / ' + model),
        verdict && verdict.status === 'unavailable'
          ? h('div', { style: { color: TONE.unavailable, fontWeight: 600, marginBottom: 2 } },
            verdict.code ? verdict.code : t('unreachable'))
          : null,
        verdict && verdict.message
          ? h('div', { style: { opacity: 0.85, wordBreak: 'break-word', marginBottom: 6 } }, verdict.message)
          : h('div', { style: { opacity: 0.7, marginBottom: 6 } }, phase === 'checking' ? '…' : t('empty')),
        recovery ? h('div', { style: { opacity: 0.7, marginBottom: 6 } }, recovery) : null,
        verdict && verdict.ageMs
          ? h('div', { style: { opacity: 0.6, fontSize: 11, marginBottom: 6 } },
            t('cached') + ' ' + humanAge(verdict.ageMs) + ' ' + t('ago'))
          : null,
        h('button', {
          type: 'button',
          onClick: () => load(true),
          disabled: phase === 'checking',
          style: {
            padding: '4px 12px',
            borderRadius: 7,
            border: '1px solid rgba(127,127,127,0.45)',
            background: 'transparent',
            color: 'inherit',
            fontSize: 12,
            cursor: phase === 'checking' ? 'default' : 'pointer',
            opacity: phase === 'checking' ? 0.6 : 1,
          },
        }, phase === 'checking' ? t('checking') : t('check'))) : null)
    }

    // ────────────────────────────────────────────────────────────────
    // 设置页的全量面板
    // ────────────────────────────────────────────────────────────────
    function SectionRow(props) {
      const { verdict, t } = props
      const tone = verdict.status === 'callable'
        ? TONE.callable
        : verdict.status === 'unavailable' ? TONE.unavailable : TONE.unknown
      const label = verdict.status === 'callable'
        ? t('callable')
        : verdict.status === 'unavailable' ? t('unreachable') : t('unknown')
      const meta = []
      if (verdict.code) meta.push(verdict.code)
      if (verdict.status === 'callable' && verdict.latencyMs) meta.push(Math.round(verdict.latencyMs) + 'ms')
      if (verdict.ageMs) meta.push(t('cached') + ' ' + humanAge(verdict.ageMs) + ' ' + t('ago'))
      const recovery = recoveryNote(verdict, t)
      return h('div', {
        style: { display: 'flex', gap: 10, alignItems: 'flex-start', padding: '8px 0', borderTop: '1px solid rgba(127,127,127,0.18)' },
      },
      h('div', { style: { minWidth: 0, flex: '0 0 34%' } },
        h('div', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          verdict.providerName || verdict.provider),
        h('div', { style: { fontSize: 11, opacity: 0.65, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          verdict.model)),
      h('div', { style: { minWidth: 0, flex: 1 } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', {
            style: {
              padding: '1px 7px', borderRadius: 999, fontSize: 11, lineHeight: '17px',
              fontWeight: 600, color: tone, border: '1px solid ' + tone, whiteSpace: 'nowrap',
            },
          }, label),
          meta.length ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, meta.join(' · ')) : null),
        verdict.message
          ? h('div', { style: { fontSize: 12, opacity: 0.75, marginTop: 3, lineHeight: 1.45, wordBreak: 'break-word' } }, verdict.message)
          : null,
        recovery
          ? h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 2 } }, recovery)
          : null))
    }

    function PreflightSection(props) {
      const { rpc, t } = props
      const [state, setState] = React.useState({ phase: 'loading', verdicts: [], mode: '', error: '' })

      const load = React.useCallback(() => {
        call(rpc, 'sub-model-precheck.status', {})
          .then((value) => {
            setState({ phase: 'idle', verdicts: (value && value.verdicts) || [], mode: (value && value.mode) || '', error: '' })
          })
          .catch((error) => {
            setState({ phase: 'error', verdicts: [], mode: '', error: String(error && error.message ? error.message : error) })
          })
      }, [rpc])

      React.useEffect(() => { load() }, [load])

      const check = () => {
        setState(prev => Object.assign({}, prev, { phase: 'checking', error: '' }))
        // 面板的「立即检查」只查"当前选中模型 + 没有新鲜结论的 provider"，
        // 不做全量 force 重探（用户口径：别一次点击烧掉全部探针）。
        call(rpc, 'sub-model-precheck.check', {})
          .then((value) => {
            setState({ phase: 'idle', verdicts: (value && value.verdicts) || [], mode: state.mode || '', error: '' })
          })
          .catch((error) => {
            setState(prev => Object.assign({}, prev, { phase: 'error', error: String(error && error.message ? error.message : error) }))
          })
      }

      const busy = state.phase === 'checking'
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          state.mode ? h('span', { style: { fontSize: 12, opacity: 0.7 } }, t('mode') + ': ' + state.mode) : null,
          h('button', {
            type: 'button', onClick: check, disabled: busy,
            style: {
              marginLeft: 'auto', padding: '5px 12px', borderRadius: 7,
              border: '1px solid rgba(127,127,127,0.4)', background: 'transparent',
              color: 'inherit', fontSize: 12, cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1,
            },
          }, busy ? t('checking') : t('check'))),
        state.error ? h('div', { style: { fontSize: 12, color: TONE.unavailable } }, t('failed') + ': ' + state.error) : null,
        state.phase === 'loading'
          ? h('div', { style: { fontSize: 12, opacity: 0.6, padding: '8px 0' } }, '…')
          : state.verdicts.length === 0
            ? h('div', { style: { fontSize: 12, opacity: 0.7, padding: '8px 0', lineHeight: 1.5 } }, t('empty'))
            : h('div', { style: { display: 'flex', flexDirection: 'column' } },
              state.verdicts.map(verdict => h(SectionRow, {
                key: verdict.provider + '/' + verdict.model,
                verdict,
                t,
              }))))
    }

    return {
      inject: ['slots', 'connection', 'locale'],
      apply(ctx) {
        // locale 是可选服务：拿不到就用内置字典，绝不因为缺服务让 UI 白屏。
        const locale = ctx.get ? ctx.get('locale') : undefined
        let t
        if (locale && typeof locale.register === 'function' && typeof locale.bind === 'function') {
          ctx.effect(() => locale.register(NS, DICT), 'sub-model-precheck: locale dictionaries')
          t = locale.bind(NS)
        } else {
          t = key => DICT.zh[key] || key
        }

        const connection = ctx.get ? ctx.get('connection') : undefined
        const rpc = connection && connection.rpc
        if (!rpc) return

        // 设置页详情面板。
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'sub-model-precheck',
          order: 95,
          label: () => t('nav'),
          inject: () => ({ rpc, t }),
        }, PreflightSection))

        // 输入框右侧状态灯。依赖客户端 modelDirectories 服务（模型选择器也用同一套），
        // 用 ctx.inject 等它就绪：缺这个服务时灯不出现，但设置页面板仍然可用。
        ctx.inject(['slots', 'modelDirectories'], (scope) => {
          scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'sub-model-precheck',
            order: 1003,
            inject: (sessionId) => ({
              store: scope.modelDirectories.directoryFor(sessionId).store,
              rpc,
              t,
            }),
          }, StatusPill)), 'sub-model-precheck: composer status pill')
        })
      },
    }
  },
})
