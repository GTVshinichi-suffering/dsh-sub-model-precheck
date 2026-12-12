# HANDOFF —— 给「下一次来改这个插件的会话」

> 这份文件是写给**未来某个 DSH 会话**的，不是写给用户看的。
> 它回答两件事：本插件**调用了哪些 DSH 组件**、**自己造了哪些组件**；
> 以及 DSH 破坏性更新之后该怎么做。

---

## 0. 铁律（用户明确要求，优先级高于一切"稳妥"做法）

**如果 DSH 的破坏性更新摧毁了某个 DSH 组件，不要备份/保留本插件里对应的旧实现来凑合，而是去调用 DSH 的新组件实现同样的功能。**

判据是**能力**，不是**代码**：

- 本文件第 1 节列的东西，所有权在 DSH。它们变了，你要做的第一件事是去 DSH 新版里找**替代的组件**。
- 本插件里对应的代码只是**调用点**。调用点该改就改、该删就删，不许"先把旧实现抄一份存起来当后备"。
- 本文件第 2 节列的东西，所有权在本插件。它们可以改、可以重构，改完要说清为什么。
- `compat.js` 里的 `CompatLlmError` / `fallbackDefineTool` / `CODES_SNAPSHOT` **不是**本插件"自己的组件"，它们是**降级护栏**：DSH 那边有就用手上的，没有就暂时用护栏顶住并如实报告缺失。**一旦 DSH 提供了新的替代组件，把这些护栏删掉，接新组件。**

依据：`dsh-plugin-subscriptions` 的 `lib/compat.js` 也是同一思路（命名空间导入避免链接期崩溃，运行时按名字取）。

---

## 1. 本插件调用的 DSH 组件（外部依赖，随 DSH 变）

写入时验证版本：**DSH 0.3.0-rc.1**（`cordis_inspect` → Runtime.getVersion）。

| # | DSH 组件 | 用到的能力 | 用在哪 | DSH 换掉后怎么接 |
|---|---|---|---|---|
| 1 | `@deepseek-ai/cordis` 的 `Context` | `ctx.llm` / `ctx.tools` / `ctx.get(name)` / `ctx.inject([...], cb)` / `ctx.effect(fn, label)` / `ctx.on(event, fn)` / `ctx.logger` | `index.js` 全部 | 找新版的服务注入与生命周期 API 替换；`inject` 数组语义（插件等哪些服务就绪）必须保留 |
| 2 | `ctx.llm`（`@deepseek-ai/dsh-llm`） | `listProviders()` 枚举已注册路由；`listModels(provider)` 列模型（能列出来就说明盘上有登录会话）；`stream(GenerateOptions)` 发一次最小请求；`providerRetryPolicy(provider)` 读该路由的重试策略 | `preflight.js` 的 `discoverTargets` / `probeTarget`；`index.js` 的 `retriesEverything` | 只要新版仍能"枚举路由 + 列模型 + 发一次带 abort 的最小流式请求 + 查重试模式"，就逐一映射过去。**这四件事就是本插件的全部外部能力需求** |
| 3 | 事件 `llm/stream`（waterfall） | 签名 `(options, next) => AsyncIterable<StreamChunk>`；`options.provider` / `options.model` / `options.messages` 可读；`next()` 放行 | `index.js` 的 `createInterceptor` | 新版若改了事件名/签名，找到等价的水位线（请求前可插入、可短路）替换。**注意：LOOP 构造的请求是 deep-freeze 的，只能读不能改** |
| 4 | `StreamChunk` / `FinishReason` 协议 | 短路时产出 `{type:'finish', reason:{kind:'error', failure:{code,message}}}`；正常完成是 `kind:'stop'/'max-tokens'/'tool-calls'` | `preflight.js` 的 `probeTarget`、`index.js` 的 `blockedStream` | 新版协议变了就按新协议产出终态。**绝对不要改成"抛异常"**：事件契约写明中间件抛错会打穿整条链，而终态块是协议允许的短路方式 |
| 5 | `LlmError` / `LLM_FAILURE_CODES`（`@deepseek-ai/dsh-llm`） | 失败码语义：`SERVER`=服务端过载、`RATE_LIMIT`、`QUOTA`、`TRANSPORT`、`AUTH`、`TIMEOUT`… | `preflight.js` 的 `DEFINITIVE_CODES` / `describeCode`；`compat.js` 的 `LlmError` / `failureCodes()` | 失败码会增删。新版码表以 DSH 为准，`DEFINITIVE_CODES` 与 `describeCode` 同步更新；**未知码必须继续按"不确定"处理，不能当"可用"也不能当"不可用"** |
| 6 | `@deepseek-ai/dsh-tools` 的 `defineTool` + `ctx.tools.register` | 构造并注册模型可调用工具（`name` / `description` / `parameters` / `output.schema` / `output.render` / `execute`） | `index.js` 的 `createTool` | 新版工具契约变了就用新契约重写 `createTool`；`compat.js` 的 `fallbackDefineTool` 只是护栏 |
| 7 | **可选**服务 `agentDefaultModel` | `currentSelection() → { provider, model, reasoningEffort? }` 读用户在模型选择器里真正选中的模型 | `index.js` 的 `selectedTargets` | 拿不到就退化成"各 provider 目录第一个"，不报错。新版若换成别的"当前模型"服务，改 `selectedTargets` 一处即可 |
| 8 | **可选**服务 `connection.fetch.register(route)` | route 形状 `{ path:'/api/<name>', methods:['POST'], requestBody:'buffered', fetch(request) }`；信封 `{type:'client-request', rpcId, method, payload}` → `{type:'server-response', rpcId, result}` | `index.js` 的 `installRpc` | 这是 Web 面板读数据的通道。新版若提供正式的插件 RPC 注册 API，**优先用新 API**，删掉手写信封这段 |
| 9 | 客户端槽位 `settings.section`（list）与 `conversation.input.right`（list, scope=session） | `ctx.slots.inject(name, () => ctx.slots.register({ name, id, order, label, inject }, Component))`；`inject: (sessionId) => props`。`conversation.input.right` 是输入框右侧的紧凑控件位（`ownerProps: []`，standardProps 含 `sessionId`/`useSession`/`useDocumentPortal` 等） | `client.js` | 槽位名/注册选项是 DSH 的，以 `cordis_inspect` → Slots.listSubTree 的**实时声明**为准（会给出 registration / ownerProps / standardProps）。槽位若被移除或改名，灯就不显示；此时退路是把详情留在 `settings.section` |
| 9b | **客户端**服务 `modelDirectories`（`@deepseek-ai/dsh-client-ui-model-selection`） | `directoryFor(sessionId).store` 是一个 snapshot store：`useSyncExternalStore(store.subscribe, store.getSnapshot)`，`snapshot.current` = `{ provider, model, reasoningEffort? }` | `client.js` 的 `StatusPill` | 这是客户端拿"当前会话正在用哪个模型"的**唯一**可靠方式；官方模型选择器自己也用它。DSH 若换掉该服务，改 `StatusPill` 里那一个 `useSyncExternalStore` 即可 |
| 9c | 槽位组件拿不到 portal | 实测 `useDocumentPortal` 是**以 prop 形式传给槽组件**的 hook（`ModelSelect({...useDocumentPortal})` 里 `const Portal = useDocumentPortal()`），但它的组件契约未知，所以本插件**故意不用**它，改用 `position: fixed` —— 与 DSH 自己的模型菜单同一做法（那个菜单也是 `position: fixed` + CSS anchor，不是 portal）。兜底：完整原因同时写进按钮的 `title` 原生提示，即使浮层被裁也能 hover 看到 | `client.js` | 若新版明确 portal 的必要性与契约，**优先换成 DSH 的 portal**，删掉 fixed 定位 |
| 10 | 客户端 `connection.rpc.call('/api', method, payload)` | 调 host 端点，返回 `{ok:true,value}` / `{ok:false,error}` | `client.js` 的 `load` / `check` | 新版客户端 RPC 形态变了就换；**payload 语义（status 只读、check 触发）别变** |
| 11 | 客户端模块装载 `window.__ModuleLoader__.load({ id, factory })` + `require('react')` | 免构建的客户端插件格式，`id` 必须等于包名 | `client.js` 顶部 | 新版若要求预构建产物或换了装载器，按 `dsh-doc` 的 `references/ui-plugin.md` 重做 |
| 12 | **可选**服务 `locale` | `locale.register(ns, {zh, en})` / `locale.bind(ns)` | `client.js` 的 `apply` | 拿不到就用内置 `DICT` 兜底，面板不许白屏 |
| 13 | **外部数据（不是 DSH 组件）**：`~/.dsh/plugins/subscriptions/usage/<provider>/open.json` | 读 `entries[]` 里 `status:"open"` 且 `quotaUsedPercent >= 100` 的窗口，取最早 `resetsAt`（epoch ms，兜底 `resetRange[1]`）；`quotaObservedAt` 判新鲜度 | `preflight.js` 的 `quotaResetAt` | 这是**另一个插件（dsh-plugin-subscriptions）的私有布局**，不属于 DSH，随时可能随它升版变化。**读不到就必须降级到 6 小时兜底，不许抛错、不许假设字段存在**。若订阅插件将来导出正式服务或 RPC，优先改用它并删掉这段磁盘读取 |

**权威来源（不要靠猜）**：
- 实时接口：`cordis_inspect`（host `Service.listService` / `Event.listEvents`；client `Slots.listSubTree`）
- 源码：`<DSH 安装>/node_modules/@deepseek-ai/dsh-llm/src/*.ts`、`dsh-tools/src/*.ts`（比 `.d.ts` 更准）
- 文档：`<DSH 安装>/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/{host-plugin,ui-plugin,tool-design,dsh-version}.md`

---

## 2. 本插件自己创造的组件（这些是"我们的"）

| 文件 | 自造组件 | 作用 |
|---|---|---|
| `compat.js` | `DSH_API`（接缝清单）、`inspectSurface()`、`failureCodes()`、`makeLlmError()`、`CompatLlmError` / `fallbackDefineTool`（护栏）、`LlmError` / `defineTool`（取值器） | 唯一允许出现 `@deepseek-ai/*` 的文件。DSH 更新时**只改这里** |
| `preflight.js` | `PROBE_MESSAGES`（重入保护的 WeakSet）、`DEFINITIVE_CODES`、`QUOTA_CODES`、`describeCode`、`isDefinitive`、`subscriptionUsageDir`、`quotaResetAt`、`resolveCacheUntil`、`VerdictCache`、`discoverTargets`、`probeTarget`（支持外部 `cancel`）、`ensureVerdict`、`preflightAll`、`summarize`、`formatAge`、`withTimeout` | 判定逻辑本体，**零 DSH 导入**（依赖由 index.js 注入），所以不会被 DSH 变更波及；只依赖 Node 内建模块读订阅插件的用量快照 |
| `index.js` | `normalizeConfig`、`selectedTargets`、`projectVerdict`、`createTool`、`blockedStream`、`retriesEverything`、`createInterceptor`（并发竞速）、`installRpc`、`PREFLIGHT_BLOCKED_CODE` | 三条出口：`model_preflight` 工具、`llm/stream` 拦截、`/api/sub-model-precheck.*` 端点 |
| `client.js` | `StatusPill`（输入框右侧状态灯）、`PreflightSection`（设置页详情）、`SectionRow`、`humanAge`、`recoveryNote`、`labelOf`、`call`、`DICT`、`TONE` | 两处 UI，共用 host 端点 |
| `cordis.patch.yml` | 插件行与配置 | 改行为不必改代码 |

数据流：`preflightAll` 是**唯一**的检查实现，工具与面板都调它（`dsh-doc` 的 user-actions 规则：一个操作两个调用方，不许两套逻辑）。

---

## 3. 必须保留的设计决定（别"顺手优化"掉，每条都有实测依据）

1. **短路的失败码必须是自有且不可重试的 `PREFLIGHT_UNAVAILABLE`。**
   实测：首版沿用探针拿到的 `SERVER`，结果 DSH 的 `llm-retry`（`normal` 模式、`maxRetries` 默认 5）把它当可重试码，对着一个已确认过载的模型又退了 5 轮 —— 正好是要避免的浪费时间。原始码写进 message，信息不丢。

2. **配额类失败（`QUOTA` / `ACCOUNT_QUOTA`）的时限必须来自订阅插件的窗口 `resetsAt`，不是分钟数。**
   用户口径原话是"时限和 subscription 给的刷新时间一模一样"。实测数据：grok 的 `open.json` 里 `quotaUsedPercent: 100`、`resetsAt` = 2026-12-14 12:21，而"5 分钟"之类的值是 pool 的本地冷却默认值。`resolveCacheUntil()` 读不到窗口才退 6 小时。

3. **⚠️ 不要相信 pool 消息里的「recovers in Xm Ys」。**
   考古结论：那句是 `dsh-plugin-subscriptions` 的 pool 自己算的 `unavailableUntil - now`，`unavailableUntil = now + cooldownMs`，`cooldownMs = providerRetryAfterMs ?? 默认值`（QUOTA/RATE_LIMIT 默认 **5 分钟**、SERVER **60 秒**、AUTH **24 小时**）。在 grok 这种 429 不带 reset 字段的 provider 上，它就是 5 分钟默认值，与真实周窗口差 35 小时。它只能当"provider 当场给的等待量"用，且只能用来**缩短**缓存，不能当重置时间展示。

4. **拦截是"并发竞速"，不是"先探后放"。**
   用户洞察：真实请求一旦开始产出 reasoning/text，就已经证明可达，探针没有存在意义。所以探针与真实请求同时跑：探针先报确定不可用 → 短路（省时间）；真实请求先出字 → `cancel.abort()` 掐掉探针（省 token）。**不要改回"阻塞等探针"**：那会让首个请求白等最多 6 秒。

5. **被 `cancel` 中止的探针不写缓存。**
   它什么都没证明。`probeTarget` 返回 `cancelled: true`，`ensureVerdict` 见到就不入库。删掉这条会导致"真实请求一出字就把缓存写成 ABORTED/unknown"，灯会莫名其妙变黄。

6. **没有「放行一次」（bypass）。**
   用户 2026-12-13 定：放行只是"让真实请求照常发给 provider"，provider 照样回同样的错，只是把已知失败换成等出来的失败。红灯期间要发消息，路径是**重测变绿**或**关掉拦截**。不要再加 bypass。

7. **`mode === 'always'` 的 provider 不拦，只报告。**
   那种模式下任何失败都会被无限重试，短路产出的终态根本止不住。`retriesEverything()` 检测到就放行，并在工具输出里标「拦不住，只报告」。`providerRetryPolicy()` 抛错时按"可拦"处理。

8. **只拦 `definitive`，不确定一律放行。**
   `TRANSPORT` / `TIMEOUT` / `UNKNOWN` / `EMPTY_RESPONSE` 只记录不拦截。错拦一次真实调用的代价，远大于多发一次探针。改这条之前先想清楚。

9. **灯的形态：输入框右侧一颗灯，不是浮层卡片，不进正文。**
   用户 2026-12-13 定。当前会话模型不是订阅 provider ⇒ **完全不存在**（`return null`），做到"用别的模型时对这个插件无感"。点开才展开详情 + 重测。

10. **探针必须走该模型的最低思考档，且档位只能从模型自己公布的列表里取。**
    用户 2026-12-13 要求"用默认 low 的思考档/无思考档去测试"。`minimalEffort()` 的取值顺序：名字命中 `none` → `minimal` → `low` → `lowest` ⇒ 否则取目录里的第一档（DSH 目录按升序）⇒ 否则**整项不传**。
    **为什么不能硬编码 `'low'`**：猜一个该模型不存在的档位会让探针返回 `INVALID_MODEL_REASONING` / `UNSUPPORTED_REASONING_EFFORT`，而这两个码在 `DEFINITIVE_CODES` 里是"确定性不可用"——于是插件会把一个好模型判死并且拦住真实调用。这是本插件最危险的失效模式，比多花 token 严重得多。
    实测证据：codex 解析到 `low` 并且请求通过了 provider（回 `SERVER` 而非档位错误）；`grok-4.20-0309-non-reasoning` 不公布任何档位，按"无思考档"不传。工具输出会标注「探针档位 low」或「探针按模型默认档」，这一点不许删，用户要能自己验证。

---

### 3.1 保留意见（用户 2026-12-13 明确要求记录）

> 用户对「保留 `model_preflight` 工具」这条**没有完全理解**。原因多半是当时把"药丸（给人看）"和"工具（给模型用）"讲成了两个入口同一逻辑，却没给一个具体场景。
>
> **若之后认为它多余，改法**（三处，别漏）：① 删掉 `index.js` 里 `ctx.effect(() => ctx.tools.register(createTool(runtime)), ...)` 这一行；② 删掉 `createTool` 函数本身；③ 删掉 `docs/DETAIL.md` 里「1. 让 Agent 查」那一节。**药丸与拦截不经过工具**，删掉后完全不受影响。反向也可行：工具留着、药丸砍掉（删 `client.js` 里 `ctx.inject(['slots','modelDirectories'], ...)` 那段）。

---

## 4. DSH 升级后的操作流程

1. `cordis_inspect` → `{platform:'host', provider:'Runtime', method:'getVersion'}`，记下新版本。
2. 改 `package.json` 的 `engines.dsh` 下界（用运行版本，含预发布后缀，如 `^0.3.0-rc.1`）。版本不符时安装会被 `incompatible-version` 拦下 —— 这是预期的，不是 bug。
3. 按第 1 节逐行核对。运行后看日志：`compat.js` 的 `inspectSurface()` 会把缺失项以 `sub-model-precheck: DSH 接缝降级，缺失 …` 形式 warn 出来。
4. 缺失项 → 去新版源码/`dsh-doc` 里找**替代组件**（**不是**自己补一份实现）。
5. 更新 `compat.js` 的 `DSH_API.surface` 表（`verifiedAgainst` 一并改）。
6. 校验：`node --check` 四个 JS → `plugin_manager` `set_plugin`（target `include:sub-model-precheck`，`enabled:true`）重排 → 实跑下面第 5 节。
7. **不要**用 pnpm 直接装、**不要**手写 profile 的 `package.json`/`cordis.patch.yml`、**不要**改 `$DSH_HOME` 下的包。

---

## 5. 验证清单（必须真跑，`application: applied` 不算验证）

1. **工具可用**：`model_preflight` 返回 verdict；第二条应标 `fromCache`。
2. **TTL 生效**：结论里出现「约 N 分钟后恢复」时，`cache` 的失败保鲜期应 ≤ N。
3. **拦截生效**（最关键的端到端验证，且不会打断当前会话）：
   a. `model_preflight({ providers:['codex'], model:<子代理允许的模型>, force:true })` —— 先埋一条 definitive 结论；
   b. `subagent` 用同一个 `provider`/`model` 起一个子代理；
   c. 期望：子代理**秒失败**，失败码 `PREFLIGHT_UNAVAILABLE`，不是 `SERVER`（若是 `SERVER`，说明第 3 节第 1 条被破坏了，又在重试）。
   d. 子代理可选模型用 `list_subagent_models(provider)` 查，不是所有模型都被允许。
4. **两处 UI 已注册**：
   - `Slots.listSubTree({root:'settings.section'})` → occupants 里有 `id: sub-model-precheck`
   - `Slots.listSubTree({root:'conversation.input.right'})` → occupants 里有 `id: sub-model-precheck`
5. **配额时限真的来自窗口**：对一个 `QUOTA` 失败的模型跑 `model_preflight`，输出里应出现「配额窗口 <具体日期> 重开，窗口数据观测于 N 分钟前」。若只显示「按 6 小时兜底」，说明磁盘读取降级了（去看 `~/.dsh/plugins/subscriptions/usage/<provider>/open.json` 是否还有 `entries[].resetsAt`）。
6. **视觉**：属于已知未验证项，见第 6 节。

---

## 6. 已知限制 / 未验证

- **两处 UI 的视觉渲染未在浏览器中核对**：本机 DSH 是桌面 GUI，内置浏览器不可接管该页面。只能确认槽位注册（第 5 节第 4 条）。配色刻意只用中性灰 + 状态色，浮层用系统色 `Canvas`/`CanvasText`，不猜主题变量名，所以明暗主题都应可读，但这是设计推断不是观测。
- **浮层可能被输入框容器裁切**：`conversation.input.right` 的槽位说明明确要求浮层 portal，但 `useDocumentPortal` 的组件契约未公开验证，所以本插件用 `position: fixed` + 最高 z-index（与 DSH 自己的模型菜单一致）。若实测被裁，两条修法：改用 `props.useDocumentPortal()` 拿 portal 组件包一层（契约若为 `{children}` 即可），或把详情移进设置页面板、灯只显示颜色。
- **配额时限耦合了订阅插件的磁盘布局**：`usage/<provider>/open.json` 的 `v:1` 结构没有兼容承诺，且实测 156 条 closed 记录里有 5 条缺 `resetsAt`。字段消失时会自动降级到 6 小时兜底，不会崩，但"一模一样"的精度会丢。`quotaObservedAt` 也意味着快照可能陈旧（实测差 12 分钟），所以文案里必须标注观测时间，不许假装实时。
- 探针**不设 `maxTokens`**：推理模型给过小的 `maxTokens` 会被判成 `EMPTY_RESPONSE` / `INVALID_MODEL_MAX_TOKENS`。代价是探针可能比理想值多几个 token。
- 预检的默认目标是「用户当前选择的模型」+「各 provider 目录第一个」，**不覆盖会话级临时切换**。真正的兜底是拦截器：它按每个真实请求的 `provider`/`model` 判定，不依赖预检猜得准不准。
- 缓存只在**进程内**，重启即清空。
- 探针本身要过一次真实请求，因此**会被计费**（通常个位数到几十个 token）。
