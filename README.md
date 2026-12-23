> `0.8.6` · provider id `orcaterm`

# magpie-orcaterm

非官方 magpie / OpenCode 供应商插件 for Tencent Cloud OrcaTerm (遨驰终端).
It exposes the built-in AI assistant as an OpenAI-compatible endpoint and keeps the
provider id `orcaterm` stable.
<!-- BEGIN GENERATED:upstream-table 由 scripts/check.mjs 生成，勿手改 -->
| 项 | 值 | 常量 |
|---|---|---|
| 对话端点 | `https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true` | `CHAT_URL` |
| 换 access token | `https://orcaterm.com/cgi/api?action=OAuthIssueAccessToken` | `OAUTH_ISSUE_URL` |
| 额度（cookie 链路） | `https://api.orcaterm.cloud.tencent.com/cgi/api` | `CAPI_URL` |
| 额度（OAuth 链路） | `https://orcaterm.com` | `OAUTH_BASE` |
| provider id | `orcaterm` | `PROVIDER` |
| 默认模型 | `TokenHub/deepseek-v4-flash` | `DEFAULT_MODEL` |
| 单次输出上限 | `max_tokens` 最多 `8096`，超出夹紧不发上游 | `MAX_TOKENS_CAP` |
| 有效上下文 | `200000` 字符（约 20 万字符），超出丢中间 | `CONTEXT_CHARS_LIMIT` |
| 同账号最小间隔 | `6000` ms，即 `10` 次每分钟每账号 | `MIN_REQUEST_INTERVAL_MS` |
| 其他端点 | `https://lightai.cloud.tencent.com/assistant` | `BASE_V1` |
| 其他端点 | `https://orcaterm.com` | `OAUTH_ORIGIN` |
<!-- END GENERATED:upstream-table -->

Install:

```bash
magpie plugin add github:nircikt/magpie-orcaterm
magpie plugin login orcaterm
magpie provider on orcaterm
magpie provider test orcaterm
```

Back up `plugin-auth.json`, `providers.json` and `plugins.json` before switching
from another OrcaTerm provider.

## Models

<!-- BEGIN GENERATED:model-table 由 scripts/check.mjs 生成，勿手改 -->
| 上游 model | 展示名 | 倍率 | 思考 | 上下文 |
|---|---|---|---|---|
| `TokenHub/deepseek-v4-pro` | Deepseek-V4-Pro · x0.31 | x0.31 | ✓ | `128000` |
| `TokenHub/deepseek-v4-flash` | DeepSeek-V4-Flash · 倍率未公开 · 已下架 | 未公开 | — | `128000` |
| `TokenHub/deepseek-v4.1-flash-1017` | DeepSeek-V4.1-Flash · x0.06 | x0.06 | — | `128000` |
| `TokenHub/glm-5.3` | GLM-5.3 · x0.77 | x0.77 | ✓ | `200000` |
| `TokenHub/glm-5.3-flash` | GLM-5.3-Flash · x0.08 | x0.08 | — | `200000` |
| `TokenHub/glm-5.2` | GLM-5.2 · 倍率未公开 · 已下架 | 未公开 | — | `200000` |
| `TokenHub/kimi-k3` | Kimi-K3 · x1.61 | x1.61 | — | `256000` |
| `Hunyuan3/hy3` | Hy3 · 免费 | 免费 | ✓ | `256000` |
| `Hunyuan3/hy4-preview` | Hy4-preview · 免费 | 免费 | ✓ | `256000` |
| `Hunyuan3/hy4` | Hy4 · x0.32 | x0.32 | ✓ | `256000` |
| `Hunyuan3/hy4-flash` | Hy4-flash · x0.03 | x0.03 | ✓ | `256000` |
| `TokenHub/minimax-m4` | Minimax-M4 · x0.32 | x0.32 | ✓ | `200000` |
| `TokenHub/kimi-k3.1-pro` | Kimi-K3.1-Pro · x1.14 | x1.14 | ✓ | `256000` |
| `TokenHub/glm-5.4` | GLM-5.4 · x0.77 | x0.77 | ✓ | `200000` |
<!-- END GENERATED:model-table -->

Wire id 仍是上表第一列；展示名里的 `x0.31` / `免费` / `倍率未公开` 是官方倍率。
Old names ending in `Free` remain accepted as aliases.

## Credits

OrcaTerm moved to a credit system on 2026-12-09 and ended the limited-time free
model promotion. Free accounts receive 1,000 credits per month; Pro accounts
receive 3,000 credits per month. Credits reset monthly and unused credits do not
carry over. Actual consumption depends on the model multiplier, input/output size
and context reuse. 插件把官方 rainbow 内置模型表（2026-12-17 版本）的倍率直接写在模型展示名里；
官方客户端仍会随版本调整，若展示名与客户端不一致，以 OrcaTerm 客户端模型选择列表为最终真值。
OrcaTerm model picker; this plugin does not invent numbers.

The plugin also applies a local account-level pacing limit of about 10 requests
per minute to reduce upstream 429 responses.

## Options

`free_only` is intentionally not supported: all built-in OrcaTerm models consume
credits. Add your own API key in OrcaTerm if you need to continue after the
monthly allowance is exhausted.

模型列表默认全部可见，但 Magpie 路由只会使用你 picked 的模型。需要全部启用时在
Magpie 里全选，或逐个执行 `magpie provider models orcaterm +<model>`。
也可以直接运行 `node scripts/expose-all.mjs --yes` 一键暴露 14 个模型。

倍率来自官方 rainbow 内置模型表；官方改表后可运行：

```bash
node scripts/sync-models.mjs          # 只报告漂移
node scripts/sync-models.mjs --write  # 更新 scripts/model-rates.json
```

## Development

```bash
node scripts/check.mjs
node --test
node scripts/verify-release.mjs
```

MIT. Unofficial plugin; 与腾讯云无关，也未获授权或背书。

## Credentials and limits

这是非官方插件，与腾讯云无关，也未获授权或背书。
The QR link uses `__Secure-ot_session` with `OAuthIssueAccessToken`; its scope is
only OrcaTerm and the desktop flow rotates a long-lived refresh token. The legacy
`uin` + `skey` pair is 等同整个腾讯云控制台登录态 and
should only be used as a fallback.

| Chain | 有效期 / refresh | 权限面 |
|---|---|---|
| `__Secure-ot_session` session → `OAuthIssueAccessToken` | **不轮换**：同一枚 session 可无限换 JWT ⇒ 真正无限自动续期（续期路线里的第一优先） | 权限面仅 OrcaTerm |
| 官方长效 `refreshToken`（桌面端） | 轮换型：每续一次换一枚，旧的在会话窗口后作废 ⇒ 必须持续续，**跨窗口即 SESSION_EXPIRED 终局** | 权限面仅 OrcaTerm |
| Console `uin` + `skey` | Session lifetime, no plugin refresh | Whole Tencent Cloud console |

### 自动续期（0.8.3）

三条防线叠在一起，正常情况下**再也不用扫码**：

1. **心跳**：宿主每隔几分钟会问一次额度（`auth.usage`），插件顺手看一眼凭据；
   另外自己起一个 10 分钟定时器（`ORCATERM_KEEPALIVE_INTERVAL_MS`），
   距到期 30 分钟（`ORCATERM_KEEPALIVE_LEAD_MS`）就续 —— 永远跨不过轮换窗口。
2. **请求时自愈**：任何聊天请求进来时，JWT 距到期 ≤90 秒就先续（`ORCATERM_PREFLIGHT=0` 可关）。
3. **身份化 journal**：续出来的新凭据写在加密 journal 里，key 用账号身份而不是 token，
   所以轮换之后宿主手里那枚旧凭据也能命中最新值，不会拿旧 token 把自己打成「需要重新登录」。

真续不动（上游终局）时会明确回 `401` + `X-Magpie-Sign-In: expired`，
消息里直接给命令：`magpie plugin login orcaterm`。`ORCATERM_KEEPALIVE=0` 可整体关掉心跳。

Responses expose `X-OrcaTerm-Action` and `X-OrcaTerm-Ignored-Params`. Error envelopes include `NEED_UIN_AND_SKEY`,
`VERIFY_SKEY_UIN_FAILED`, `429` and `10050000`.

这个 provider **不提供工具桥**：`tool_call` / `toolcall` 都是 `false`。客户端即使
发来 `tools` / `tool_choice`，插件也不会注入工具提示词，不会把文本标记翻译成
`tool_calls`。上游只可能返回 `action:"review"`，插件会把它转成可读说明。

## Privacy and compatibility

隐私：对话内容会发送到 OrcaTerm。 Do not paste credentials or secrets into
chat. The system prompt uses the undisclosed `emphasisPrompt` field; upstream does
not execute client tools and only emits `action:"review"`. Images are supported by
部分模型支持图片；上游协议会变，没有版本承诺。

不支持 `temperature`、`top_p`、`stop`、`response_format`、`seed`、`tool_choice`
等 OpenAI 参数；上游协议没有对应槽位，插件会忽略它们。需要稳定复现时请用提示词，
不要依赖这些参数。

Debugging switches: `ORCATERM_REFRESH_LEAD_MS`, `ORCATERM_CONTEXT_TOKENS`,
`ORCATERM_TRIM_CHARS`, `ORCATERM_STREAM_IDLE_MS`, `ORCATERM_DEBUG_FILE`,
`ORCATERM_MIN_INTERVAL_MS`, `ORCATERM_LOGIN_MODE`, `ORCATERM_LOGIN_DEBUG_FILE`,
`ORCATERM_DIRECT_FETCH`, `ORCATERM_TRANSPORT`, `ORCATERM_STATE_DIR`,
`ORCATERM_PREFLIGHT` (`0` turns off the request-time renew in the loader),
`ORCATERM_KEEPALIVE` (`0` turns off the heartbeat), `ORCATERM_KEEPALIVE_LEAD_MS`,
`ORCATERM_KEEPALIVE_INTERVAL_MS`.


