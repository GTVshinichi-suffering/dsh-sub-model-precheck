# dsh-sub-model-precheck

Know whether a subscription-backed model can be called **before** spending a real request on it.

If you use [dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions) to drive
ChatGPT/Codex, Claude, Grok, GitHub Copilot or Google AI Ultra inside DeepSeek Harness, some of your
requests are doomed before they start: the provider is overloaded, the rate-limit window is closed,
the subscription quota is exhausted, or the login expired. This plugin finds that out first — and
skips the request instead of waiting for the same failure to arrive the slow way.

![Settings panel](assets/screenshot-1.png)

## What it does

**A status light in the composer.** When the selected model belongs to a subscription provider, a
small light appears at the right of the composer: grey while checking, then green *Reachable* or red
*Unreachable*. Click it for the failure code, the reason, how long ago it was checked, and a
**Re-check** button. When the selected model is not a subscription provider the light does not exist
at all.

**A settings page.** Settings → Model preflight lists every logged-in subscription model with its
latest verdict.

**An interception point.** A real request runs *concurrently* with a probe: if the probe proves the
model unavailable first, the request is short-circuited; if the real request starts streaming first,
the probe is cancelled to save tokens.

## How it decides

1. **Local pass** — a provider whose model catalog can be listed has a stored login session; a verdict
   still inside its freshness window is reused without probing.
2. **Live probe** — one minimal request through the exact same path a real call takes (auth, token
   refresh, rate limiting, account pool). Success proves reachability; the failure code names the cause.

The probe always uses the model's **lowest advertised reasoning effort** (`none` → `minimal` → `low` →
`lowest`, falling back to the first catalog entry, and omitting the field entirely when the model
advertises none). It never hardcodes an effort name: an unsupported effort would come back as a
reasoning error and make the plugin judge a healthy model dead.

## Cache freshness

| Verdict | How long it is reused |
| --- | --- |
| Callable | 20 minutes |
| `QUOTA` / `ACCOUNT_QUOTA` | until the subscription's own quota window resets, read from `dsh-plugin-subscriptions`' usage snapshot; 6 hours when that cannot be read |
| Other failures | 20 minutes, shortened by any wait the provider itself reported (30 s floor) |

Every result states how old it is. Nothing is capped above 7 days.

## Install

Not published to npm yet, so install it from a checkout:

1. `git clone https://github.com/GTVshinichi-suffering/dsh-sub-model-precheck.git`
2. **Plugins → Add plugin** in DSH, and point at the cloned folder.

Requires DSH `^0.3.0-rc.1` and `dsh-plugin-subscriptions` for the providers themselves.

## Configuration

Edit the row's `config` (`cordis.patch.yml` shows every key with its default):

```yaml
intercept:
  mode: auto        # off | auto | block  — auto probes when there is no fresh verdict
  probeOnMiss: true
  timeoutMs: 6000   # interception probe budget; on timeout the request is let through
probe:
  timeoutMs: 20000  # tool / panel probe budget
cache:
  successTtlMs: 1200000
  failureTtlMs: 1200000
models: {}          # e.g. { codex: gpt-6.1-terra } to pin the probed model per provider
providers: []       # empty = every logged-in subscription provider
```

The agent-facing tool is `model_preflight` (`force`, `providers`, `model`). It exposes the same check
so the agent can run it on request.

## Limitations

- A probe is a **real, billable** request — a few to a few dozen tokens. Switching to a subscription
  model with no cached verdict triggers one.
- **No bypass.** A red light means the request is skipped; the ways forward are *Re-check* or turning
  interception off. Letting a known-failing request through only makes the same failure slower.
- Providers whose retry policy is `always` are reported but never blocked — an unbounded retry loop
  defeats any short-circuit.
- Only subscription providers are covered. Other routes (`deepseek-account`, …) are left alone.
- Cache lives in the current process; a restart forgets it.
- Reading the quota reset time couples this plugin to `dsh-plugin-subscriptions`' private
  `usage/<provider>/open.json` layout. When that cannot be read, it degrades to the 6-hour fallback —
  it never throws and never assumes a field exists.

## 中文说明

在真正调用订阅型模型**之前**查明它现在能不能调：服务端过载、限流窗口未开、订阅额度耗尽、登录
失效，都能提前发现，并把注定失败的请求直接拦下，而不是等它慢慢失败。

输入框右侧会出现一颗灯：模型属于订阅 provider 时才存在，先灰（检测中）再变绿「可达」或红
「不可达」；点开可看失败码、原因、多久前探的，以及**重测**按钮。设置 → 模型预检 有全量详情页。

探针固定走该模型公布的最低思考档；配额类失败的缓存时限直接对齐订阅插件记录的窗口重置时间。

完整说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## Maintaining this

DSH has breaking changes; this plugin keeps every `@deepseek-ai/*` import in one file
(`compat.js`) and documents exactly which DSH components it calls, which components it owns itself,
and which design decisions must not be "simplified" away — see **[docs/HANDOFF.md](docs/HANDOFF.md)**
before changing code.

## License

MIT
