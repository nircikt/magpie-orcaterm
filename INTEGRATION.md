# INTEGRATION — 四个反代仓库的方案取舍

对比对象（全部实际 clone 读过代码）：

| 代号 | 仓库 | 语言 | 定位 |
|---|---|---|---|
| `dsh` | lyp0709/orcaterm-model-proxy | JS | DSH 插件，功能最完整（工具/图片/面板/裁剪） |
| `py` | hey7195/orcaterm_proxy | Python | 桌面客户端 CDP 读 token，人设覆盖最狠 |
| `go2` | ZFXing-lite/orcaterm2api | Go | 账号池 + 冷却 + 降级策略 |
| `bridge` | JoneMini/orcabridge | Go | 工具桥接 + 反问识别，协议理解最深 |
| `mag` | hg1048596-pixel/opencode-orcaterm-auth | JS | magpie 插件骨架（钩子形状的唯一权威） |

---

## 1. 采用（进实现）

### 1.1 对话 URL 要带全参数 —— 来自 `dsh`

```
POST https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true
```

`csrfCode` 空值也要带，`sseresume=true` 影响服务端会话恢复行为。只写 `name`+`mode` 是残缺的。

### 1.2 `emphasisPrompt` 是**独立字段**，不是把 system 塞进 input —— 来自 `dsh` + `py`

这是最重要的一条修正。上游没有 `system` 字段，但**有**一个服务端高优先级槽位：

```js
{ conversationId, user, input: {...}, stream: true, emphasisPrompt: "<system + 工具清单 + 图片提示>" }
```

- `py` 的实测结论：`emphasisPrompt` 在服务端**拼到系统提示词后部，能压过 OrcaTerm 默认人设**；
  直接往 `input.input` 里塞 `[System]` 段无效（被当用户输入）。
- `dsh` 用它注入工具清单，模型才会输出原生工具信封。

所以：`toUpstreamBody` 必须返回 `emphasisPrompt` 字段；system 前缀方案只作为兜底（`emphasisPrompt` 为空时）。

### 1.3 两代凭据链路，优先新一代 —— 来自 `dsh` + `mag`

| | 旧链路 | 新链路（**默认**） |
|---|---|---|
| 凭据 | 控制台 `uin` + `skey` cookie | `__Secure-ot_session`（`orcaterm.ai` / `orcaterm.com` 域） |
| 换取 | 直接用 | `POST {ORIGIN}/cgi/api?action=OAuthIssueAccessToken` → `AccessToken`（JWT） |
| 有效期 | 直到登出控制台 | 2 小时，**可自动续期**（再调一次同接口） |
| 权限面 | **整个腾讯云控制台**（CVM/账单/API 密钥） | 仅 OrcaTerm |
| 调用方式 | `Cookie: uin=…; skey=…` | `Authorization: Bearer <JWT>` |

推论：**新链路是正确默认**，旧链路留着手动兜底。续期走 `OAuthIssueAccessToken`，不需要重新扫码。

> 实测边界：伪造 Bearer 被拒（`NEED_UIN_AND_SKEY`），但真实 JWT 可用 —— 这是 `dsh` 已在跑的链路。
> cookie 名有大小写两种写法（`__Secure-ot_session` / `__Secure-otSession`），归一化时都要认。

### 1.4 反问识别响应头 —— 来自 `bridge`

上游经常先反问「是否按这个思路开始执行？」，此时是**正常 200 + `finish_reason: stop`**，
真实意图记在响应头里。必须透出，否则客户端把反问当最终答案：

```
X-OrcaTerm-Action: ask | review | done
```

### 1.5 工具桥接：明确不采用 —— 来自 `bridge` 的反面结论

早期版本曾把客户端 `Bash` / `WebFetch` 映射到上游原生工具名，但上游请求体的
`user.setting.tools` / `approvedTools` 始终为空，响应也没有被翻译成 OpenAI
`tool_calls`。这条链路既不会真正执行工具，又会让客户端误以为模型有工具能力。

0.5.1 起删除整个工具桥：`tool_call` / `toolcall` 均为 `false`，`tools` /
`tool_choice` 不注入，`action:"review"` 只转成可读说明。若将来要做本机工具，
应另做插件内部 agent 执行循环，而不是恢复这条半截桥。

### 1.6 上下文裁剪的具体数值 —— 来自 `dsh`

阈值 200,000 字符 → 裁剪到 100,000 字符（不是裁到刚好 200k），至少保留最近 8 条，`system` 永不丢。
带 `{trimmed, dropped, beforeChars, afterChars}` 返回，便于诊断。

### 1.7 429 要能驱动换号 —— 来自 `go2`

`go2` 的 keypool 区分三类冷却：`Cooldown429` / `Cooldown5xx` / `ErrCooldown`，并给出 `CooldownReason`。
magpie 侧对应做法：**429 响应必须带 `Retry-After`**，magpie 才会把该账号标记冷却并换下一个号；
只回 429 不带 `Retry-After` 会被当成"临时错误"反复打同一个号。

---

## 2. 不采用

| 方案 | 出处 | 为什么不进 magpie 插件 |
|---|---|---|
| 本地 Python 网关（OpenAI/Anthropic 双协议） | `mag` 的 `gateway/` | magpie 自己就是网关，重复实现等于双份维护 |
| `/v1/messages` Anthropic 翻译层 | `py` | magpie 已把各协议统一成 chat completions，插件收的是统一体 |
| 45+ 渠道聚合、自动签到续期 | free-riding-agent | 那是渠道池产品，不是单 provider 插件 |
| 桌面客户端 `data.bin` / `10123` WS relay | `py` / `mag` | 只在装了 Windows 客户端的机器可用，magpie 里是伪需求 |
| 自建 Web 控制台 | `mag` | magpie 已有账号卡片与用量面板 |

---

## 3. 相对上一版 SPEC 的差异（实现必须遵守）

1. `CHAT_URL` 追加 `&csrfCode=&sseresume=true`。
2. `toUpstreamBody` 增加返回 `emphasisPrompt`（system + 工具清单），system 不再只拼 `input.input`。
3. 凭据支持双链路：`{ kind: "oauth", accessToken }` 与 `{ kind: "cookie", uin, skey }`，
   loader 按 `kind` 决定 `Authorization: Bearer` 还是 `Cookie:`。
4. 响应头只透出 `X-OrcaTerm-Action`；工具桥相关头已删除。
5. 裁剪：200k → 100k，keep 8，返回统计。
6. 429 必带 `Retry-After`。
7. 删除工具桥；provider 明确声明无工具能力。
