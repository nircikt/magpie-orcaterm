# SPEC — magpie-orcaterm（反代 OrcaTerm AI）

所有模块**必须**按本文件的签名实现。签名不匹配 = 装配失败。改签名先改本文件。

质量基线参照 `_audit/1111`（cat-clash/magpie-marvis-final）：入口只装配、钩子分文件、
测试 `node --test`、`scripts/check.mjs` 卡文档漂移。

---

## 1. 上游事实（已实测，不要重推）

### 1.1 对话

```
POST https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true
Content-Type: application/json
```

请求体（形状有硬校验，`input.id` 必须 uuid v4）：

```js
{
  conversationId: `cid-${randomUUID()}-orcaterm`,
  user: { id: <userId|"">, setting: {} },
  input: {
    id: randomUUID(),          // 必须 v4
    type: "start",
    input: "<文本>",            // 兜底：system 前缀 + transcript 也拼在这里
    files: [],                  // 图片：base64 放这里
    historyMessages: [],        // 恒空；历史以 transcript 写进 input.input
  },
  stream: true,
  emphasisPrompt: "<system + 工具清单>",   // ← 服务端高优先级槽位，压人设靠它
}
```

> `emphasisPrompt` 是未公开字段，但它才是"系统提示词"的正确落点：服务端把它拼到系统提示词后部，
> 实测能压过 OrcaTerm 出厂运维人设。直接往 `input.input` 里塞 `[System]` 段无效（被当用户输入）。
> 两者同时用：`emphasisPrompt` 为主，`input.input` 前缀为兜底。

### 1.2 鉴权（本机实测 2026-11-30）

| 送出的凭据 | 上游返回 |
|---|---|
| 无 / 只有 `skey` / 只有 `p_uin`+`p_skey` | `{"code":500,"message":"NEED_UIN_AND_SKEY"}` |
| `uin` + 假 `skey` | `{"code":500,"message":"VERIFY_SKEY_UIN_FAILED"}` |
| `uin` + 真 `skey`（腾讯云控制台 SSO） | 正常 SSE |
| `Cookie: ot_session=<ot_session>` | `NEED_UIN_AND_SKEY`（**原样当 cookie 不认**） |
| `Authorization: Bearer <伪造 JWT>` | `NEED_UIN_AND_SKEY`（伪造的拒） |
| `Authorization: Bearer <OAuthIssueAccessToken 换来的 JWT>` | 可用（新一代链路，见 INTEGRATION §1.3） |

**HTTP 状态码恒为 200，错误在 body 里。** 只看 status 的健康检查必然假绿。

`uin` 带不带 `o` 前缀都认。`csrfCode` / `Origin` / `Referer` / `X-CsrfCode` 都不是门槛。

### 1.3 额度

```
POST https://api.orcaterm.cloud.tencent.com/cgi/api?action=DescribeUserBillingStatus&t=<seq>
```

返回 `usageStats[]`，取 `feature === "hunyuan_ai"` 的那条：`{quotaLimit, quotaUsed, quotaStartDate, quotaEndDate}`。
这个接口**不接受任何 data 字段**（多塞一个回 `property xxx should not exist`）。

### 1.4 流

SSE 帧里三套正文来源，必须都处理：

| 字段 | 语义 |
|---|---|
| `content` | 增量 |
| `reasoningContent` | 思考增量 |
| `fullContent` | **累计全文** → 必须换算成增量，否则整段重复 |

## 2. 模型表（只有这 14 个可对外暴露）

| wire id（发给上游） | 展示名 | 官方倍率 | 思考 | 上下文 |
|---|---|---|---|---|
| `TokenHub/deepseek-v4-pro` | Deepseek-V4-Pro · x0.31 | x0.31 | ✓ | 128000 |
| `TokenHub/deepseek-v4-flash` | DeepSeek-V4-Flash · 倍率未公开 · 已下架 | 未公开 | | 128000 |
| `TokenHub/deepseek-v4.1-flash-1017` | DeepSeek-V4.1-Flash · x0.06 | x0.06 | | 128000 |
| `TokenHub/glm-5.3` | GLM-5.3 · x0.77 | x0.77 | ✓ | 200000 |
| `TokenHub/glm-5.3-flash` | GLM-5.3-Flash · x0.08 | x0.08 | | 200000 |
| `TokenHub/glm-5.2` | GLM-5.2 · 倍率未公开 · 已下架 | 未公开 | | 200000 |
| `TokenHub/kimi-k3` | Kimi-K3 · x1.61 | x1.61 | | 256000 |
| `Hunyuan3/hy3` | Hy3 · 免费 | 免费 | ✓ | 256000 |
| `Hunyuan3/hy4-preview` | Hy4-preview · 免费 | 免费 | ✓ | 256000 |
| `Hunyuan3/hy4` | Hy4 · x0.32 | x0.32 | ✓ | 256000 |
| `Hunyuan3/hy4-flash` | Hy4-flash · x0.03 | x0.03 | ✓ | 256000 |
| `TokenHub/minimax-m4` | Minimax-M4 · x0.32 | x0.32 | ✓ | 200000 |
| `TokenHub/kimi-k3.1-pro` | Kimi-K3.1-Pro · x1.14 | x1.14 | ✓ | 256000 |
| `TokenHub/glm-5.4` | GLM-5.4 · x0.77 | x0.77 | ✓ | 200000 |

倍率来源：OrcaTerm rainbow 内置模型表（2026-12-17 版本）。官方客户端调整后以客户端模型选择列表为准。
`scripts/sync-models.mjs` 可直接对比官方表；`scripts/model-rates.json` 是离线基线。

**没有命名空间前缀 = `LLM(x) is not loaded`。** 别名：`deepseek` / `glm` / `kimi` / `hunyuan` / `moonshot`、展示名本身，以及旧的 `… Free` 名称。
旧 id（`qwen3` / `deepseek-reasoner` / `kimi-latest` / `hunyuan-turbos`）**不暴露**：界面选不到，属绕过 UI，有判定异常风险。

## 3. 硬限制

| 项 | 值 | 处理 |
|---|---|---|
| `max_tokens` 上限 | 8096 | 超过自动夹紧，不发上游 |
| 限流 | 10 次/分钟/账号 → 同账号最小间隔 6000ms | 打满返回 **HTTP 200 + `{"code":429}`** |
| 有效上下文 | ~200000 字符（超出丢中间） | 超阈值裁最老轮次，保留 system + 最近 8 轮 |
| 工具执行 | 上游**不执行**，只发 `action:"review"` | 降级成可读说明，不提供工具桥 |

## 4. 模块契约

### src/context.mjs
```js
export const PROVIDER = "orcaterm"
export const PROVIDER_NAME = "orcaterm"
export const SDK = undefined            // magpie 内置 OpenAI SDK：留空
export const BASE_V1 = "https://lightai.cloud.tencent.com/assistant"
export const CHAT_URL = "https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true"
export const CAPI_URL  = "https://api.orcaterm.cloud.tencent.com/cgi/api"
export const OAUTH_BASE = "https://orcaterm.com"
export const ICON                       // data:image/png;base64[…]（≤1MB）
export const DEFAULT_MODEL = "TokenHub/deepseek-v4-flash"
export const MAX_TOKENS_CAP = 8096
export const CONTEXT_CHARS_LIMIT = 200_000
export const MIN_REQUEST_INTERVAL_MS = 6000
export function modelSpecs(): Array<{id,name,thinking,context,aliases:string[]}>
export function canonicalModelId(v): string     // 别名/展示名/裸 id → wire id；未知原样返回
export function displayModelId(v): string       // wire id → 展示名；未知原样返回
export function staticModels(): Record<string, object>   // config 钩子用（modalities 数组 + tool_call 下划线）
export function providerModels(): Record<string, object> // provider.models 用（capabilities.input 对象 + toolcall）
```

### src/body.mjs
```js
/** OpenAI body → 上游 body。system 拼进 input.input 前缀（上游无 system 字段）。 */
export function toUpstreamBody(body, { conversationId, userId })
/** 从 messages 里摘出 system 文本（第一条起、按序、去空） */
export function extractSystem(messages): string
/** 历史裁剪：超 limit 字符时丢最老轮次，保留 system + 最近 keepTurns 轮 */
export function trimTranscript(messages, { limitChars = 200_000, keepTurns = 8 } = {}): { messages, dropped: number }
/** 图片内容块 → upstream files[]（data URI 与 http(s) URL 都收） */
export function toInputFiles(messages): Array<{ name, type, url }> // 实际实现包括 text/content/contentType/bytes
```

### src/wire.mjs
```js
/** 把上游 SSE 字节流翻译成 OpenAI chat.completion.chunk 流（ReadableStream<string>） */
export function translateSse(upstreamBody, { model, includeUsage = false }): ReadableStream<string>
/** 单帧解析：区分正文/思考/累计全文，返回 {content?, reasoning?} */
export function parseDelta(obj, state): { content?: string, reasoning?: string }
/** 非流式：把 SSE 流聚合成一个 chat.completion 对象 */
export async function collectCompletion(upstreamBody, { model }): Promise<object>
```

### src/errors.mjs
```js
/** 上游 JSON / 纯文本 / 429 信封 → 归一错误 */
export function classifyUpstream(payload): { status: number, type: string, message: string, signIn?: "expired" }
export function isRateLimit(payload): boolean       // HTTP200 + code 429
export function isAuthFailure(payload): boolean     // NEED_UIN_AND_SKEY / VERIFY_* / code 10050000
export function toOpenAiError(err): { error: { message, type, code } }
```

### src/pacing.mjs
```js
export function createPacer({ minIntervalMs = 6000, penaltyMs = 60_000, now = Date.now } = {})
// 返回 { wait(key): Promise<void>, penalize(key): void }
```

### src/hooks/loader.mjs
```js
export function loaderHook(input, options)   // 返回 async (args) => Response
```
`args`: OpenAI 兼容请求（`{ model, messages, stream, max_tokens, tools }`），返回标准 `Response`。

### src/hooks/methods.mjs —— 形状已用线上实现复核（不要再猜）

```js
export function methods() {
  return [
    {
      type: "oauth" | "code" | "auto",
      label: "微信扫码登录",
      async authorize() {                 // ⚠ 必须**立刻**返回，不许 await 用户
        return {
          url,                            // 给宿主/用户打开的授权页
          opened: true,                   // true = 我们自己开了窗口，宿主别再开系统浏览器
          method: "auto" | "code",
          instructions: "…",
          async callback(url, input, signal) { /* 真正等用户的地方 */ },
        }
      },
    },
  ]
}
```

`callback()` 必须解析成这个对象（缺字段 magpie 就不落盘）：

```js
{
  type: "success",
  access: "<accessToken 或 cookie 串>",
  refresh: "<refreshToken；没有就重复 access>",   // ⚠ 必须有，否则「登录成功但列不出账号」
  expires: <epoch ms；不知道给 0>,
  accountId: "<卡片显示名>",
  uid: "<稳定身份，用于去重>",
  metadata: { kind: "oauth" | "cookie", openid?, uin?, skey?, ... },  // loader 随时要用
}
```

至少三种方法：`oauth`（微信扫码 → `ot_session`）、`code`（粘贴 `uin=…; skey=…` 或回调地址）、`auto`（CDP 读本机浏览器）。

### src/hooks/loader.mjs 拿到的 creds 形状

`loaderHook(input, options)` 里的 `input` 提供 `getAuth()`，返回上一节那个对象。
凭据分流看 `metadata.kind`：`oauth` → `Authorization: Bearer access`；`cookie` → `Cookie: uin=…; skey=…`。

### src/hooks/refresh.mjs
```js
export function refreshHook()   // async (creds) => creds（返回**合并**后的完整 creds）
```

### src/hooks/usage.mjs
```js
export function usageHook()   // async (creds) => [{ name:"AI 问答", display:"积分说明…", aside:true }]
```

### src/hooks/config.mjs / models.mjs
```js
export function configHook()   // async (cfg) => void（只补缺，用户改过的优先）
export function modelsHook()   // async (getAuth) => Record<string, object>
```

## 5. 铁律

1. **config.models 必须有内容**：未登录时它决定 `magpie provider list` 显示几个模型。
2. **authorize/登录方法立即返回**，等待用户动作放在回调里。
3. **refresh 是合并语义**：只返回新字段会覆盖旧 creds。
4. **不静默空回复**：上游空流 / 非 SSE（HTML 登录页）必须转成显式错误。
5. **凭据只落 magpie 的 `plugin-auth.json`**，插件不写额外文件、不打印 token。
6. 错误信息里 URL 去查询串（`redactUrl`）。

## 6. 测试要求

- `node --test`，全部纯单元（mock fetch / mock SSE），**不联网**。
- 必测：body 转换（system 前缀、transcript、uuid）、SSE 三套正文来源、`\r` 行尾、半包、缺 `[DONE]`、
  429 信封、401 判据、max_tokens 夹紧、裁剪边界、模型别名归一、`magpie` 元数据一致性。
- `scripts/check.mjs` 至少校验：入口可 import、只导出一个插件函数、provider id、模型数 = 14、
  README 版本与 package.json 一致、README 默认值表与源码一致（正则抽值，抽不到就 fail）。
