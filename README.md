# 腾讯 OrcaTerm · magpie / OpenCode 供应商插件

> `0.4.12` · provider id 固定为 **`orcaterm`**（已有账号、路由组、模型配置全部无缝沿用）
>
> 本文档只描述**当前代码**的行为。版本变更历史见 [`CHANGELOG.md`](./CHANGELOG.md)，
> 各家反代仓库的方案取舍见 [`INTEGRATION.md`](./INTEGRATION.md)。

> ⚠ **本插件是非官方插件**：与腾讯云、OrcaTerm 官方无关，也没有得到任何形式的授权或背书。
> 它调用的是 OrcaTerm 内置 AI 助手**未公开**的接口，官方随时可以改、可以封。用它就要接受这一点。

---

## 1. 这是什么

把腾讯云 OrcaTerm（遨驰终端）内置 AI 助手接成 OpenAI 兼容端点，让 magpie / OpenCode
把 9 个模型当成一个普通 provider 用。

它做的事只有三件：

1. 把 OpenAI 的 `chat.completions` 请求翻译成上游 `/assistant/chat` 的形状；
2. 把上游 SSE 里三套正文来源（`content` / `reasoningContent` / `fullContent`）翻译回
   OpenAI 的 `chat.completion.chunk`；
3. 把上游**恒为 HTTP 200** 的错误信封（`code: 429` / `code: 10050000` / `NEED_UIN_AND_SKEY` …）
   翻译成下游认识的错误，并带上 `Retry-After`。

不做的事：不代理终端、不代理 SSH、不碰 CVM 与账单、不写第二个凭据文件（凭据只落 magpie 的
`plugin-auth.json`）。

### 同一后端的其他 provider

腾讯云的 AI 对话后端（`lightai.cloud.tencent.com`）是**多产品共用**的，只靠 `?name=` 区分产品线。
下面三个插件和本插件共用同一后端、同一套鉴权、同一个额度池（`hunyuan_ai` 1000 次/月），
**可以同时安装**，各自是独立的 provider 卡片：

| provider | 插件 | 安装 |
|---|---|---|
| `lighthouse` | [magpie-lighthouse](https://github.com/nircikt/magpie-lighthouse) · 腾讯云 Lighthouse AI（轻量应用服务器） | `magpie plugin add github:nircikt/magpie-lighthouse` |
| `cvm` | [magpie-cvm](https://github.com/nircikt/magpie-cvm) · 腾讯云 CVM AI（云服务器） | `magpie plugin add github:nircikt/magpie-cvm` |
| `ssl` | [magpie-ssl](https://github.com/nircikt/magpie-ssl) · 腾讯云 SSL 证书 AI | `magpie plugin add github:nircikt/magpie-ssl` |

> 额度是**账号级单池**：装四个不会让额度翻倍；但某一条撞限流（10 次/分）时，换另一个 provider 发能立刻继续。

---

## 2. 模型表（9 个）

**上游 id 必须带命名空间前缀**：`glm-5.3` 会被上游拒成 `LLM(glm-5.3) is not loaded`，
`TokenHub/glm-5.3` 才通。表里第一个反引号列就是发给上游的 `model`。

<!-- BEGIN GENERATED:model-table 由 scripts/check.mjs 生成，勿手改 -->
| 上游 model | 展示名 | 思考 | 上下文 |
|---|---|---|---|
| `TokenHub/deepseek-v4-pro` | Deepseek-V4-Pro Free | ✓ | `128000` |
| `TokenHub/deepseek-v4-flash` | DeepSeek-V4-Flash Free | — | `128000` |
| `TokenHub/deepseek-v4.1-flash` | DeepSeek-V4.1-Flash Free | — | `128000` |
| `TokenHub/glm-5.3` | GLM-5.3 Free | ✓ | `200000` |
| `TokenHub/glm-5.3-flash` | GLM-5.3-Flash Free | — | `200000` |
| `TokenHub/glm-5.2` | GLM-5.2 Free | — | `200000` |
| `TokenHub/kimi-k3` | Kimi-K3 Free | — | `256000` |
| `Hunyuan3/hy3` | Hy3 Free | ✓ | `256000` |
| `Hunyuan3/hy4-preview` | Hy4-preview Free | ✓ | `256000` |
<!-- END GENERATED:model-table -->

- 上表的顺序与 `src/context.mjs` 的 `modelSpecs()` 一致，`scripts/check.mjs` 会逐行比对，
  手改这张表会直接让自检变红。改表请改源码，再 `node scripts/check.mjs --write`。
- 别名：`deepseek` / `glm` / `kimi` / `hunyuan` / `moonshot`，以及展示名本身（大小写不敏感）。
  别名会归一成上表的上游 id：老路由不会因为改了模型名而 400。
- **旧 id 不暴露**：`qwen3` / `deepseek-reasoner` / `kimi-latest` / `hunyuan-turbos` 在界面上
  选不到。它们在上游可能还能打，但那是绕过产品 UI 调用，判定异常的风险归调用方 —— 所以
  `config` 钩子会把它们从用户配置里**删掉**，其余未知条目原样保留。
- 额度是**单一池**：9 个模型共用账号的 `hunyuan_ai` 额度，不按模型区分。

---

## 3. 安装与登录（四种方式，默认走最安全的那条）

```bash
magpie plugin add github:nircikt/magpie-orcaterm   # 从 GitHub 安装
magpie plugin login orcaterm             # 选任意一种登录方式
magpie provider on orcaterm              # ← 必须在 login 之后
magpie provider test orcaterm            # 出字验证
```

> **顺序不能反**。magpie 只把「至少拿到过一个账号」的插件 provider 写进 `providers.json`，
> 所以 `plugin add` 之后立刻 `provider on` 会报 `no provider "orcaterm"` —— 这不是插件坏了，
> 是还没登录。先 `plugin login`，再把开关打开。

四种登录方式（`src/hooks/methods.mjs`，按推荐顺序）：

| 方式 | 需要什么 | 说明 |
|---|---|---|
| **微信扫码**（`oauth`，默认） | 手机上的微信 | 插件起一个本地小页（自带二维码）→ 扫码 → code 换 `ot_session` → 再换 JWT。**权限面仅 OrcaTerm**，2 小时自动续期。不需要 Chromium |
| 粘贴 cookie（`code`） | 任一已登录的浏览器 | 两种都能粘：`uin=…; skey=…`（控制台会话，权限面大）或 `__Secure-ot_session=…`（新一代，权限面小） |
| 从控制台会话导入（`auto`） | 本机装了 Chrome / Edge | 起一个隔离 profile 的浏览器，让你在里面扫腾讯云的码，然后读 `uin`/`skey`。**权限面是整个腾讯云控制台**，仅在前两条走不通时用 |
| 从本机浏览器导入（`auto`） | 本机浏览器里已登录过 | 读隔离 profile 里已有的登录态，不需要再扫（日常浏览器的 cookie 是 App-Bound 加密，读不出） |

登录成功后：

- 卡片上的账号名取 `accountId`，去重靠 `uid`；
- 额度卡片显示「免费 · 10 次/分钟」（静态文本，不查上游 —— 原因见 CHANGELOG 0.4.5 / 0.2.1 / 0.1.1）；
- 凭据过期由 `auth.refresh` 续期。**新链路**（`kind: "oauth"`）能自己续，旧链路
  （`kind: "cookie"`）续不了，只能重新登录。

---

## 4. 上游协议与鉴权面

### 4.1 鉴权：两种凭据形态，一种判定

本机实测（2026-11-30，原始返回见 `SPEC.md` 第 1.2 节）：

| 送出的凭据 | 上游回什么 |
|---|---|
| 无凭据 / 只有 `skey` / 只有 `p_uin` + `p_skey` | `{"code":500,"message":"NEED_UIN_AND_SKEY"}` |
| `uin` + 假 `skey` | `{"code":500,"message":"VERIFY_SKEY_UIN_FAILED"}` |
| `uin` + 真 `skey`（控制台 SSO 会话） | 正常 SSE |
| `Authorization: Bearer <ot_session>`（桌面端起票） | `NEED_UIN_AND_SKEY` —— `/chat` **不认**这一种 |
| `Authorization: Bearer` + `OAuthIssueAccessToken` 换来的 JWT | 正常 SSE（新链路就是这么跑的，见第 5 节） |

三条硬结论：

1. **HTTP 状态码恒为 200**，错误在 body 的 `code` 里。只看 `response.status` 的健康检查必然假绿，
   这是本插件所有错误判据都先解析 body 的原因。
2. `uin` 带不带 `o` 前缀都认；`csrfCode` / `Origin` / `Referer` / `X-CsrfCode` 都不是门槛
   —— 但**要带上**（见 4.2 表的对话端点），`csrfCode` 空值也得在 URL 里。
3. **Bearer 认不认，看是哪一种 Bearer**：`ot_session`（桌面端凭据）当 Bearer 用会被拒，
   `OAuthIssueAccessToken` 换来的 JWT 可以用。两者在协议上不通用，所以凭据分流按
   `metadata.kind` 决定，绝不「哪个字段有就用哪个」。最后一行来自 `INTEGRATION.md` §1.3
   引用的实测，不是本机复测。

### 4.2 上游端点与硬限制（整表从 `src/context.mjs` 生成）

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

这张表由 `scripts/check.mjs` 从源码常量渲染：值改了表就红，抽不到值也红（不静默兜底）。
改端点请改 `src/context.mjs`，再 `node scripts/check.mjs --write`。

### 4.3 请求形状

上游对请求体有硬校验，`input.id` 必须是 **uuid v4**，缺了就是一段看不懂的报错：

```js
{
  conversationId: `cid-${randomUUID()}-orcaterm`,
  user: { id: <userId | "">, setting: {} },
  input: { id: randomUUID(), type: "start", input: "<文本>", files: [], historyMessages: [] },
  stream: true,
  emphasisPrompt: "<system + 工具清单>",   // ← 服务端高优先级槽位，见第 9 节
}
```

- 上游**没有** `system` 字段，但有一个**未公开**的高优先级槽位 `emphasisPrompt`：
  内容被拼到服务端系统提示词后部，能压过 OrcaTerm 的出厂人设（「你是云端运维助手」）。
- `historyMessages` 恒空，历史以 transcript 形式写进 `input.input`；
- 图片放 `input.files[]`：`{ name, mimeType, bytes(裸 base64), details:{acp:{type:"image",mimeType}} }`。
  只收 data URI（上游不认 `uri`/远端 URL），MIME 白名单 png / jpeg / webp / gif。

---

## 5. 凭据：两代链路对比

| 凭据来源 | 换取方式 | 有效期 | 权限面 |
|---|---|---|---|
| `__Secure-ot_session`（`orcaterm.com` / `orcaterm.ai` 域，**默认**） | 调 `action=OAuthIssueAccessToken`（完整 URL 见 4.2 表）换 `AccessToken`（JWT），之后 `Authorization: Bearer <JWT>` | 2 小时，**可自动续期**（再调一次同接口，不用重新扫码） | **仅 OrcaTerm**，不涉及 CVM / 账单 / API 密钥 |
| 微信扫码（`client:"desktop"` 桌面端同款） | `/oauth/wechat/exchange` 拿 `accessToken` + **长效 `refreshToken`**（`<jti>.<n>.<43 字符>`），续期发 `{refreshToken}` | access 2 小时；refreshToken **长效**，过了 2 小时仍可续（0.4.12 起） | **仅 OrcaTerm** |
| 微信扫码（网页端，老账号） | 同上但请求没带 `client:"desktop"`，响应里的 `refreshToken` 只是 accessToken 副本 | 2 小时，**过期即死**（上游整条会话回收，只能重扫） | **仅 OrcaTerm** |
| 腾讯云控制台 `uin` + `skey` cookie（**兜底**） | 直接放进 `Cookie:` 头，没有换取步骤 | 跟着腾讯云控制台登录态走（数小时级），**无法续期**，只能重新登录 | **等同整个腾讯云控制台登录态**：CVM、账单、API 密钥全部在内 |

结论与用法：

- **默认走新一代**：`metadata.kind === "oauth"` → `Authorization: Bearer`。权限面仅 OrcaTerm。
- **2 小时掉线的根治点是长效 `refreshToken`**：OrcaTerm 桌面客户端调 `/oauth/wechat/exchange`
  时会多带 `client: "desktop"`，只有那时响应才有那枚可反复使用的 refreshToken；
  不带就是网页端行为（refreshToken = accessToken 副本），2 小时过期后 `OAuthRefreshToken`
  一律回 `SESSION_EXPIRED`。0.4.12 起插件按桌面端做法走，并优先用 refreshToken 续期。
  **老账号需要重新扫码一次**才能拿到长效凭据。
- **旧一代只作兜底**：`metadata.kind === "cookie"` → `Cookie: uin=…; skey=…`。
  它之所以只当兜底，不是因为过期快，而是因为**它等价于把整个腾讯云控制台交出去** ——
  泄露一次，损失远超「AI 额度」。
- 两种 cookie 名（`__Secure-ot_session` / `__Secure-otSession`）都认，归一化时大小写都要处理。
- 手里的续期凭据若是 `__Secure-ot_session`，续期就是再调一次 `OAuthIssueAccessToken`；
  若只有 2 小时 JWT（老账号），续期窗口更窄，JWT 未过期时失败只记 `kept`，不误标退出。

**建议只用扫码凭据。** 确实要用控制台 cookie 时，用一个独立的、没绑支付方式、没开 API 密钥的
子账号。

---

## 6. 响应头

上游的正常回答与「反问」在 body 里长得一样（`finish_reason: stop`），真实意图记在响应头里，
所以插件会把它们透出到下游：

| 响应头 | 取值 | 含义 |
|---|---|---|
| `X-OrcaTerm-Action` | `ask` | **上游在反问**（例如「是否按这个思路开始执行？」），这不是最终答案 |
| | `review` | 上游请求执行工具，工具本身由客户端在本机跑 |
| | `done` | 正常终答 |
| `X-OrcaTerm-Bridge` | `off` / `safe` / `all` | 本次请求实际生效的工具桥档位 |
| `X-OrcaTerm-Unsupported-Tools` | 逗号分隔的工具名 | 客户端给了、但上游没有对应原生工具的工具名，如实列出 |

客户端看到 `X-OrcaTerm-Action: ask` 就该继续对话，而不是把这一轮当答案收下 ——
否则表现就是「模型总是先问一句就不动了」。

---

## 7. 硬限制与节流

数字全部在 4.2 的表里（从源码渲染），这里只讲每条限制**怎么被处理**：

| 限制 | 处理方式 |
|---|---|
| `max_tokens` 有硬上限 | 超过就夹紧，**不发上游** —— 发了是整条请求 400，不是降级 |
| 约 10 次每分钟每账号 | 按账号分时间轴节流（默认最小间隔见 4.2 表）；打满回 **HTTP 200 + `code: 429`**，插件翻译成 429 并**带 `Retry-After`**，这样 magpie 才会把该账号标冷却、换下一个号 |
| 有效上下文约 20 万字符（超出丢中间） | 超阈值裁最老轮次：裁到约一半、至少保留最近 8 轮，`system` 永不丢 |
| 上游不执行工具 | 降级成文本 + `X-OrcaTerm-Action: review`，工具由客户端在本机跑 |

只回 429 不带 `Retry-After` 会被 magpie 当成「临时错误」，于是反复打同一个号 —— 那是另一种形式的自杀。

可调参数只有三个环境变量（默认值以源码为准，README 不抄数字，抄了就会漂）：

| 变量 | 作用 |
|---|---|
| `ORCATERM_TOOLS_BRIDGE` | 工具桥档位：`off` / `safe`（默认）/ `all`。`all` 的语义见第 9 节第 2 条 |
| `ORCATERM_MIN_INTERVAL_MS` | 覆盖同账号最小间隔（排查限流时用，调小等于主动撞 429） |
| `ORCATERM_REFRESH_LEAD_MS` | 续期提前量：离过期还有多久就让宿主去换 JWT |
| `ORCATERM_TRANSPORT` | `https`（默认）= `node:https` 直连；`fetch` = 退回全局 fetch + 临时剥代理变量 |
| `ORCATERM_DIRECT_FETCH` | 只对 `ORCATERM_TRANSPORT=fetch` 生效：设 `0` 关掉"剥代理" |
| `ORCATERM_CONTEXT_TOKENS` | 统一覆盖所有模型的**声明**上下文（token）。不设则用每模型实测值（deepseek 128k / GLM 200k / Kimi·混元 256k） |
| `ORCATERM_LOGIN_MODE` | `capture` 强制本地扫码页；`console` 走控制台会话链路（`uin`+`skey`，有效期数天） |
| `ORCATERM_STATE_DIR` | 传输偏好与 DNS 缓存的落盘目录（默认 `~/.magpie-orcaterm`）。宿主每请求冷启动插件，内存状态存不住 |
| `ORCATERM_TRIM_CHARS` | 插件自己的裁剪阈值（字符），默认 20 万。超过后模型会漏读中间，所以别把它当成"能塞更多" |

> **关于「请求超出其 128K 上下文 · 已跳过」**：那是 magpie 按**声明值**拦的，不是模型撑不住。
> 想在一个长会话里继续用，三条路：① 换窗口更大的模型（`Kimi-K3` 256k / `GLM-5.3` 200k）；
> ② 新开会话；③ 设 `ORCATERM_CONTEXT_TOKENS=200000` 提高声明值（服务端实测能吃 ~120 万字符的请求体，
> 代价是超过 ~20 万字符后模型开始漏读中间）。

**为什么默认用 `node:https` 而不是 `fetch`**（这是实测出来的，不是偏好）：

magpie 宿主进程带着 `HTTPS_PROXY` 起来时，**Bun 会在启动阶段就把代理解析固化进全局 `fetch`** ——
运行时 `delete process.env.HTTPS_PROXY` 对它无效。代理一旦抽风，本插件所有外发请求会在约
**5 秒后 `ECONNRESET`**：同样的代码、同样的时刻，插件进程外 18/18 全通，宿主内 30~70% 被重置。
`node:https` 不读那几个代理变量，并且**显式传 agent**（Node ≥24 在 `NODE_USE_ENV_PROXY=1` 时
默认 agent 也会吃 env 代理）—— 两套运行时下都能强制直连。

排查用的调试变量（不影响业务）：
- `ORCATERM_DEBUG_FILE=<路径>`：把每次上游请求的 URL / 头名 / 重试次数追加写进该文件，
  用于定位「间歇性连接被重置」这类只有宿主环境能复现的问题。
- `ORCATERM_LOGIN_DEBUG_FILE=<路径>`：登录换票失败时记录上游返回码与 state/code 前 8 字符
  （不留全值）；未设置时写到系统临时目录的 `orcaterm-login-debug.log`。

---

## 8. 错误对照表

| 下游看到的 | 上游原始形态 | 真实原因 | 怎么办 |
|---|---|---|---|
| 401 + 响应头 `x-magpie-sign-in: expired` | `{"code":500,"message":"NEED_UIN_AND_SKEY"}` | 凭据缺失或已被登出 | 重新登录；新链路会先尝试续期一次 |
| 401 + `x-magpie-sign-in: expired` | `{"code":500,"message":"VERIFY_SKEY_UIN_FAILED"}` | `uin` 与 `skey` 不是一对（复制残了 / 已失效） | 重新扫码。别只换 `skey`，两者必须同源 |
| 401 + `x-magpie-sign-in: expired` | `{"code":"10050000","message":"Invalid or expired AccessToken"}` | OAuth JWT 过期（`code` 可能是数字也可能是数字字符串，两种都认） | 走 `OAuthIssueAccessToken` 续期；续不上就重新登录 |
| 429 + `Retry-After` | **HTTP 200** + `{"code":429}` | 该账号被限流（约 10 次每分钟） | 换号，或等 `Retry-After`。别重试同一个号 |
| 429 + `Retry-After` | 额度类文案（`hunyuan_ai` 用尽） | 额度用完也归 429，不归 502 | 对 magpie 来说动作一样：换号 |
| 502 | 空流、HTML 登录页、非 SSE | 上游掉了登录态或改版（常见于「回复永远是空的」） | 先跑 `node --test` 排除本地，再重新登录；仍旧就去看第 9 节 |

判定顺序是 `isAuthFailure` → `isRateLimit` → HTTP 200 之外的一切，全部**先解析 body**：
HTTP 200 在这里不代表成功。`signIn` 标记走响应头 `x-magpie-sign-in`，不塞进 body ——
塞进去客户端只会把它当普通错误文本显示。

---

## 9. 已知边界

说实话的部分，这些不是待办，是设计上的取舍：

1. **上游不执行工具**。它只会发 `action:"review"` 请求执行，工具本身永远在客户端本机跑。
   所以「工具调用」在本插件里是**协议翻译**，不是能力。
2. **工具桥 `all` 档作用于远端主机，不等于本地**。上游的原生工具名是 `remote_read` /
   `remote_write` / `remote_grep`，操作的是 OrcaTerm 连着的**那台服务器**的文件，不是调用方本机。
   拿本地路径试会得到「文件不存在」—— 那是行为正确，不是 bug。默认档位是 `safe`
   （只桥 `Bash` → `execute_command`、`WebFetch` → `fetch`），由 `ORCATERM_TOOLS_BRIDGE` 控制。
3. **图片仅部分模型支持**，目前只有两个模型能收：`DeepSeek-V4.1-Flash` 与 `Kimi-K3`（实测能正确读出图里的文字）。
   其余模型 `attachment: false` —— 尤其 **GLM-5.3 收到非空 `files` 直接 400**
   （`rejected by an internal MaaS component`），**Hy3 收下但没视觉**（同一张图两次答不同结果）。
   对不支持的模型，插件会主动把图丢掉，不让请求撞 400。
   图片必须以 **base64 data URI** 提供（`data:image/png;base64,…`）；远端 URL 不会被发送，
   因为上游只认 `files[].bytes`，不认 `uri`。服务端限制：单张 10 MB、最多 10 张、总量 50 MB，
   MIME 仅 png / jpeg / webp / gif。
4. **协议会变**。这是未公开接口，没有版本承诺，改版即瘫，只能靠测试和 probe 对齐。
5. **`emphasisPrompt` 是未公开字段**。它是目前唯一能压过出厂人设的槽位；一旦上游改掉它，
   表现为「系统提示词不生效」。兜底是把 system 拼进 `input.input` 前缀，但那只是用户输入，
   权重完全不同。
6. **反问会被当成终答**（如果客户端不看 `X-OrcaTerm-Action`）。协议层已经透出，行为层看客户端。
7. **`code: 429` 与 `code: 10050000` 的 `code` 可能是字符串**。判据一律宽容解析，两种形态都认。
8. **上游没有模型列表接口**。9 个模型是静态注册表，新增模型得改代码。

---

## 10. 隐私

- **凭据只落 magpie 的 `plugin-auth.json`**。插件不写第二个凭据文件，不打印 token，
  不把凭据发往除上游之外的任何地址（无遥测、无统计、无第三方上报）。
- **`uin` + `skey` 等同整个腾讯云控制台登录态**。谁拿到它，谁就能操作你账号下的 CVM、账单、
  API 密钥 —— 不是「只能聊天」。所以：**建议只用扫码凭据**（权限面仅 OrcaTerm，
  且 2 小时可自动续期）。
- **对话内容会发到上游**（`lightai.cloud.tencent.com` / `orcaterm.com`），与你在网页版
  OrcaTerm 里聊天的数据路径一致。别在对话里贴凭据、密钥、身份证号这类东西。
- **图片会以 base64 随请求发到上游**（仅 `DeepSeek-V4.1-Flash` / `Kimi-K3`，见第 9 节第 3 条）。
  选图前先想一下这张图能不能给出去。
- 从本机浏览器导入时，插件起的是**隔离 profile**，不读你日常浏览器的 cookie 库
  （Chrome 127+ / 新版 Edge 用 App-Bound 加密，第三方进程本就读不出）。
- 错误信息里的 URL 会去查询串（`redactUrl`），避免把 `skey` 写进日志。

---

## 11. 开发与自检

```bash
node scripts/check.mjs            # 交付面自检：退出码 0 = 通过 / 1 = 失败
node scripts/check.mjs --write    # 按 src/context.mjs 重写 README 的两张生成表
node --test                       # 纯单元测试，mock fetch / mock SSE，不联网
```

`scripts/check.mjs` 卡的是**文档漂移**这一类静默错误：入口只导出几个函数、`provider id`、
模型数 = 9、README 的两张表与源码逐字一致、版本号三处一致、敏感信息扫描。抽不到值就是失败，
没有默认值兜底 —— 这是它唯一值得存在的地方。

它查不到的三件事：真凭据打一次上游、429 真实命中、工具桥 `all` 档的远端语义。

目录（改哪块看哪个文件）：

| 文件 | 职责 |
|---|---|
| `index.mjs` | 只做装配，六个钩子全部来自 `src/` |
| `src/context.mjs` | 端点常量、模型表、别名归一、图标 |
| `src/body.mjs` | OpenAI body → 上游 body（`emphasisPrompt`、transcript、裁剪、图片） |
| `src/wire.mjs` | 上游 SSE → OpenAI chunk（三套正文来源） |
| `src/errors.mjs` | 错误归一（HTTP 200 信封在这里被拆开） |
| `src/pacing.mjs` | 按账号节流 |
| `src/hooks/*` | `config` / `methods` / `refresh` / `loader` / `usage` / `models` |

---

## 12. 许可

MIT，见 [`LICENSE`](./LICENSE)。再次提醒：非官方插件，与腾讯云、OrcaTerm 官方无关；
用它之前请自己确认这符合你与腾讯云之间的服务条款。
