## 0.8.6 — 2026-12-24

**把 0.8.5 的说法改准：备用钥匙是「尽力而为」，真机验证它救不回来。**

真机把这轮实验走完了，结论要如实写进来：

- 备用钥匙（`metadata.spareRefresh`）**可以**从另一条并行会话装进来 —— 07:44 用 06:25 那条
  会话的 token 轮换成功，说明同账号多会话并存成立。
- 但**轮换出来的后继 token 之后不被接受**：07:45 用它装好、07:46 拿它续期即
  `SESSION_EXPIRED`，07:49 单独再试同样 `SESSION_EXPIRED`。即上游不认「用过一次的轮换链」。
- 期间主钥匙（07:17 登录那条）**完全不受影响**，真机 `✓ chat 4732 ms`。

因此：`spareRefresh` 只有在你手里真有一条**活着的独立会话**时才有用；从轮换里「攒」出来的
备用钥匙无效。默认不装，`scripts/arm-spare.mjs` 保留为手工工具（它会先验活再写入）。
`refresh.mjs` 的降级逻辑仍保留（有活备用钥匙时确实能用，单测覆盖），但**不再当成卖点**。

主线仍是 0.8.3 的心跳续期：每 60 秒看一次，距到期 30 分钟就续，正常运行时根本走不到备用钥匙。

验证：293/293 tests、check 84/0。
## 0.8.5 — 2026-12-24

**备用钥匙：主 refreshToken 被判死时，用另一条并行会话救回来（不必重扫）。**

今天把「不轮换链路」彻底查清了，结论三条（都留了证据）：

1. 微信 `POST /oauth/wechat/exchange` 的响应里**没有** `ot_session`，只有轮换型 `refreshToken`
   （真机字段：`userId,providerUsername,avatar,accessToken,expiresIn,refreshToken`）。
2. 控制台扫码拿到 `uin`+`skey` 后访问 `orcaterm.ai/terminal`，**仍铸不出 `ot_session`**
   （cookie 只有 `ot_sid`/`lifeId`），和源码里 2026-11-30 的实测记录一致。
3. 控制台 cookie 链路上游直接拒：`VERIFY_SKEY_UIN_FAILED`。

所以「真·不轮换」在这个账号/当前上游不可得。能做的是把轮换链路做到掉不了：

- **备用钥匙**（本版）：`metadata.spareRefresh` 存另一条独立微信会话的 refreshToken。
  实测上游允许同账号并存多条会话（06:25 那条在 07:17 再登录后仍能换出 JWT）。
  主钥匙终局失败时，`refresh.mjs` 自动降级到备用钥匙，成功后把它**提升为主钥匙**
  并删掉已死的旧值（`spareUsedAt` 留痕）。
- `scripts/arm-spare.mjs`：装/查备用钥匙。会先轮换一次验证它活着，再写入。
  `node scripts/arm-spare.mjs <token>` / `--from-backup <bak 文件>` / `--show`。
- `oauthCreds` 新增 `spare` 参数；登录路本身不变（一次扫码只产一枚钥匙）。
- 验证：293/293 tests（新增 2 条：主死备活能救回并提升、主活不动备用）、check 84/0。
## 0.8.4 — 2026-12-24

**登录时就把「不轮换」的凭据抓住，新账号默认落在永久续期链路上。**

- `exchangeWechatCode` 现在也读 `ot_session`（会话型、`OAuthIssueAccessToken` 可无限换、不作废旧值），
  旧版只取轮换型 `refreshToken`，等于主动挑了个会过期作废的凭据。
- `oauthCreds`：`refresh` 改为 **session 优先**（`sess || rt || access`），两枚都留在 metadata
  （`ot_session` / `refreshToken`），续期路线表照旧按耐久性排。
- 微信扫码与无浏览器兜底两条登录路都会把 `ot_session` 传下去。
- 登录诊断：成功时向 `ORCATERM_LOGIN_DEBUG_FILE` 写一行「响应字段名 + 拿到了哪种长效凭据」
  （只写字段名，不写值），下次"到底走哪条链路"一秒可查。
- 验证：291/291 tests（新增 1 条：session 优先且仍保留轮换凭据兜底）、check 84/0、verify-release 7/7。

## 0.8.3 — 2026-12-24

**把「2 小时要重扫」变成「永远自动续期」。**

- **续期路线按耐久性重排**：`__Secure-ot_session`（不轮换，可无限换 JWT）优先，轮换型 `refreshToken` 次之，
  老账号 JWT 末位。0.8.1 及以前是 refreshToken 优先 —— 一个有 session 的账号会被轮换型凭据拖死。
  多条路线并存时先收集失败，只有全部终局才判 `expired`（session 死但 refreshToken 活着 = 账号没死）。
- **心跳续期**：宿主每次轮询额度（`auth.usage`，实测一直在刷）顺手看一眼凭据；插件自己再起一个
  10 分钟定时器（unref）。距到期 30 分钟就续（`ORCATERM_KEEPALIVE_LEAD_MS` / `ORCATERM_KEEPALIVE_INTERVAL_MS`，
  `ORCATERM_KEEPALIVE=0` 关闭），永不跨过轮换会话窗口。60 秒内只续一次，避免轮询与定时器重复出网。
- **journal key 改成账号身份**（原来是凭据材料）：轮换换了 token 之后，宿主手里那枚旧凭据仍能命中
  journal 里最新的一枚，不会拿旧 refreshToken 打上游把自己打成 `INVALID_REFRESH_TOKEN`（需要重新登录）。
- 未登录/续不动仍走 0.8.2 的可操作 401（`X-Magpie-Sign-In: expired` + `magpie plugin login orcaterm`）。
- 验证：290/290 tests（新增 `tests/keepalive.test.mjs` 10 条）、check 84/0、verify-release 7/7、真机 SSE 200 全流。

## 0.8.2 — 2026-12-24

**修「已显示登录，但每个请求都失败：API 密钥无效」。**

- 真因（2026-12-24 本机实测）：access JWT 于 `2026-12-22T22:55:58Z` 到期；宿主唯一一次 `auth.refresh` 在
  `2026-12-23T19:40:15Z` 被网络 abort（`This operation was aborted`）→ 插件按「非终局」返回 kept →
  此后没有重试 → 上游回收整条 OAuth 会话（`OAuthRefreshToken` 回 `SESSION_EXPIRED`，已是终局）→
  死 token 继续发往 `/assistant/chat`，上游回 `401 / code 10050000`，宿主把它显示成「API 密钥无效」。
- `auth.refresh`：传输层失败（abort / timeout / ECONNRESET / socket hang up…）原地重试 3 次
  （400ms / 1200ms 退避）；终局码（`SESSION_EXPIRED` / `INVALID_REFRESH_TOKEN`…）不重试，避免撞节奏风控。
- loader 新增请求时自愈：JWT 距到期 ≤ 90s（或已过期）时先续一次再出网；还有长效凭据就顺手救活，
  真续不动就回 `401` + `X-Magpie-Sign-In: expired`，消息直接写明「请重新登录：`magpie plugin login orcaterm`」，
  不再让用户看到「API 密钥无效」这种误导读法。`ORCATERM_PREFLIGHT=0` 可关。
- 自愈本身永不拦请求：它抛错只记 debug 日志，请求照常按旧路径走。
- 验证：280/280 tests（新增 `tests/preflight.test.mjs` 12 条）、真机非流式 200、死凭据路径实测 264ms 内返回可操作 401。

## 0.8.1 — 2026-12-18

- 流式请求改为先聚合上游完整响应：若只有 reasoning 没有最终答复，自动追加“只给最终答复”回灌重试，最多两次，成功后才输出 SSE。
- 代价：流式首字节不再早于完整上游响应；换来的是 reasoning-only 自动恢复，不再把思考当答案或只返回 retryable error。
- finish 帧继续携带 action；`content_rewritten` 保持原协议取舍。
- 验证：268/268 tests、check 84/84、真机非流式与流式均 200。

## 0.8.0 — 2026-12-18

- usage 窗口改用宿主认识的 `resetsAt` ISO 字段，`magpie quota` 现在能看到下次刷新日期。
- 倍率漂移 workflow 从“只失败”升级为“刷新 `model-rates.json` 并自动开 PR”。
- 验证：267/267 tests、check 84/84。

## 0.7.1 — 2026-12-18

- `scripts/expose-all.mjs` 改用模型的展示名（带倍率）调用 `magpie provider models`，避免新版模型因基名不匹配只暴露 13/14；Windows 直接调用 `magpie.com`，不再使用 shell 拼接。
- 验证：266/266 tests、check 84/84。

## 0.7.0 — 2026-12-18

**把上一轮列出的 P1/P2 收口。**

- 思考档位按模型 clamp：Hy4 / Hy4-flash 的 `low/max` 夹到 `high`，避免上游不支持的档位。
- refresh journal 改为 AES-256-GCM 加密（key 独立 0600 文件），旧明文 journal 仍可读取。
- 新增 `.github/workflows/model-drift.yml` 每日对比官方 rainbow，倍率/模型漂移自动失败。
- 新增 `scripts/expose-all.mjs`，`--yes` 一键把 14 个模型加入 Magpie 路由池。
- model-rates.json 检查改为动态模型数，不再把 14 写死在测试里。
- usage 缓存改为模块级 Map，并在聊天请求开始时主动失效。
- 新增 cookie 链路 billing 单测；OAuth / cookie 两条链路都有回归。
- 流式 finish 帧继续携带 action；流式 reasoning-only 提供 retryable error 帧。

验证：`266/266 tests`、`check 84/84`、`release gate 7/7`。

## 0.6.2 — 2026-12-18

- 恢复「展示名即模型键」：宿主模型选择器按对象键渲染，0.6.0/0.6.1 的稳定基键会让界面看不到倍率。现在键和展示名都带倍率，确保 UI 显示 `x0.31` / `免费` / `已下架`。
- 验证：265/265 tests、check 85/85。

## 0.6.1 — 2026-12-18

- 流式 finish 帧补 `action` 字段（`completion` / `ask` / `review` / `done`），解决长正文尾部信封无法靠首 4KB 响应头识别的问题。
- 验证：265/265 tests、check 85/85。

## 0.6.0 — 2026-12-18

**模型目录对齐官方当前表，思考档位真正下发，倍率可自动对账。**

- 模型从 9 个扩到 14 个：新增 Hy4、Hy4-flash、Minimax-M4、Kimi-K3.1-Pro、GLM-5.4；V4-Flash / GLM-5.2 标记「已下架」并保留兼容。V4.1-Flash 主 wire id 切到官方当前 `-1017`，旧 id 仍可通过别名归一。
- 思考档位 `low/high/max/off` 现在映射到上游 `thinking` / `reasoning_effort`；Hunyuan 只发 `reasoning_effort`，Kimi-K3.1-Pro 强制 `temperature=1`。
- 模型表改用稳定键（基名）作为 config/provider 键，展示名单独带倍率；官方改倍率时不会把用户选择当成新模型。
- 新增 `scripts/sync-models.mjs` + `scripts/model-rates.json` 倍率基线；`node scripts/sync-models.mjs` 可直接对比官方 rainbow，`check.mjs` 离线校验源码与基线。
- 图片白名单按官方 `supportImg` 扩到 6 个模型。
- `fullContent` 流式改写若已发正文，改为明确 `content_rewritten` error 帧，不再静默截断。
- 流式 reasoning-only / content_rewritten 的 error 帧带 `retryable:true`。
- chat 直连在“连接未建立”类错误时可安全切代理；已发出请求后的 reset 仍不重发。
- refresh 锁增加 30s 心跳；usage 窗口增加下次刷新日期。

验证：`265/265 tests`、`check 85/85`、`release gate 7/7`、真机新模型与思考档位回归通过。

## 0.5.3 — 2026-12-18

**修掉流式信封键名只写一半时的泄漏。**

- 真机流式回归发现上游会把 `{"action":…}` 拆成 `{"act` + `ion":…`；旧安全窗口只在看到完整 `"action":` 后才扣住，前 6 个字符会先流给客户端。
- `startsAsEnvelope` / `trailingEnvelopeStart` 改为识别 `{"action":` 的任意前缀，键名只写一半也整段扣住，收尾再解包。
- 新增 `{"act` + `ion":` 的回归用例；测试 `264/264`。

## 0.5.2 — 2026-12-18

**官方倍率上模型名，并修掉剩余的高风险边角。**

- 模型展示名直接带官方倍率：`Deepseek-V4-Pro · x0.31`、`GLM-5.3 · x0.77`、`Kimi-K3 · x1.61`、`GLM-5.3-Flash · x0.08`、`DeepSeek-V4.1-Flash · x0.06`；Hy3 / Hy4-preview 标「免费」；官方已下架的 V4-Flash / GLM-5.2 标「倍率未公开」。倍率来源为 OrcaTerm rainbow 内置模型表（2026-12-17 版本）。
- chat POST 禁止任何连接级重试：`httpFetch` 支持 `retry:false`，避免上游已收到请求但响应断开时重复计费。
- HTML 登录页改为 401 + `X-Magpie-Sign-In: expired`，不再误报 502。
- `conversationId` 改为每次请求新生成，避免上游复用 cid 把无关对话串在一起。
- refresh 增加跨进程文件锁 + journal：锁内先读另一个进程刚写入的新 token，避免轮换 refreshToken 被重复消费。
- 非流式 reasoning-only 自动追加“只给最终答复”回灌，最多两次；仍失败才返回 `reasoning_only`。
- proxy 链路改为空闲看门狗，不再用总时长 120s 切断长流。
- usage 卡片恢复真实积分查询（`ai_credits` 优先、`hunyuan_ai` 兜底），8s 超时 + 60s 缓存，失败回退静态说明。
- 响应头 `x-orcaterm-ignored-params` 透明列出被忽略的 OpenAI 参数；usage 的 prompt_tokens 按消息内容估算。
- README 增加倍率来源、能力边界和发布说明。

验证：`node --test` 全绿、`node scripts/check.mjs` 全绿、`node scripts/verify-release.mjs` 七门全过。

## 0.5.1 — 2026-12-18

**协议解析与宿主健壮性收敛，删除半截工具桥。**

- 删除客户端工具桥：`tool_call` / `toolcall` 均为 `false`，不再注入 `tools` 提示词、不再返回 `X-OrcaTerm-Bridge` / `X-OrcaTerm-Unsupported-Tools`，也不再把 `tool_calls` 历史伪装成可执行轮次。
- 新增 `src/envelope.mjs` 作为唯一信封解析层：只认 `completion|ask|review|done` 且必须有控制字段；普通 JSON 代码块不再被误删；未闭合信封会从已写出的 `taskCompletion` / `question` 中救回正文，或明确报 `envelope_incomplete`，绝不把原始 JSON 漏给用户。
- 流中错误帧（`{"code":429}`、鉴权信封、纯文本 `data:`）不再被静默丢弃，统一按 401/429/502 分类；已有正文时用 SSE error 帧收口，避免 200 假成功。
- 普通请求丢弃 reasoning，只有请求显式开启思考时才回传 `reasoning_content`；只有思考没有正文时返回 `reasoning_only`，不再把思考当最终答案。
- `fullContent` 前缀改写不再重发全文，避免 append-only 客户端拼出重复内容；非流式仍使用最终全文。
- 增加 `ORCATERM_STREAM_IDLE_MS`（默认 120000ms）作为 socket 空闲超时，覆盖“连上但不发数据”。
- 凭据解析收敛到 `src/credential.mjs`，删除 loader / usage / cookie 三处重复的 cookie、JWT、csrf 实现。
- refresh 增加单飞：同一枚轮换 refreshToken 并发调用只消费一次；会话表满时改为淘汰最旧一条，不再整表清空。
- 代理环境变量剥离改为引用计数，避免并发请求互相恢复；system 不再同时写 `emphasisPrompt` 和 `input.input`，transcript 分隔符碰撞会转义。
- README 增加“不提供工具桥 / 不支持参数”的能力边界。

验证：`node --test` 256/256、`node scripts/check.mjs` 全绿、`node scripts/verify-release.mjs` 七门全过。

## 0.5.0 — 2026-12-16

**切换到积分制展示，移除 Free 字样。**

- 模型展示名去掉 `Free`，旧 `… Free` 名称保留为兼容别名。
- 不再把模型标记为 `free: true`；官网已于 2026-12-09 结束限时免费活动。
- 额度卡片改为积分说明：免费版 1,000 积分/月，专业版 3,000 积分/月，不结转。
- 模型积分倍率不从公开 API 编造；以 OrcaTerm 客户端模型选择列表为准。
- README 按 `magpie-workbuddy` 风格精简为安装、模型、积分、选项和开发五段。
- 同步更新 npm / registry 描述与版本号。
## 0.4.13 — 2026-12-14

**插件宿主不再被上游 RST 打死**，并清掉误入库的调试日志。

- `loader` 的 `fetch` 入口加外层兜底：`handleChat` 内部任何未捕获异常（尤其上游 socket 被 RST 时的 `ECONNRESET`/`socket hang up`）一律转成 502 信封，而不是以未处理的 promise 拒绝冒到宿主 SDK —— 后者在 Bun 里会让**整个插件宿主退出**（实测 `magpie provider test orcaterm` → `the plugin host quit: exit status 1`）。
- 新增 `upstream_reset` 错误码（匹配 `socket hang up` / `ECONNRESET` / `other side closed`），便于区分「上游断连」与「上游报错」。
- `debugLog` 提到模块级（兜底 catch 也要用；原先是 `handleChat` 内部常量）。
- 删除误入库的 `_login-oauth.txt`（`magpie plugin login` 的输出重定向，含本机代理路径；`.gitignore` 早已忽略 `_login-*.txt`，但该文件在规则之前就已提交）。

验证：`node --test` 250/250（新增 3 例：fetch 直接 reject / 首包读取报错 / 响应头读取抛错，都必须返回 502 而不是 reject）。

## 0.4.12 — 2026-12-14

**根治「登录 2 小时就掉」**：微信 OAuth 的 `accessToken` 只有 2 小时，且过期后上游整条会话回收 —— 以前插件拿它当续期凭据，所以过了 2 小时只能重扫。现在按 OrcaTerm 桌面客户端的真实做法走长效 `refreshToken`：

- `/oauth/wechat/exchange` 请求体补 `client: "desktop"`。只有带上它，响应里才有那枚 82 字符长效 `refreshToken`（`<jti>.<n>.<43 字符>`）；不带时响应里的 `refreshToken` 只是 accessToken 的副本，续期必回 `SESSION_EXPIRED`。
- `OAuthRefreshToken` 有长效 `refreshToken` 时发 `{refreshToken}`，没有才退回 `{accessToken}`；响应轮换出新 `refreshToken` 时校验 `jti` 配套后换新，不配套则保留旧值。
- `refreshOAuthToken` 的错误消息同时带上 `Error.Code`（以前只取 Message，`SESSION_EXPIRED` 被当成普通抖动）。
- `sessionOf()` 不再把 `refreshToken` 形状误当 `__Secure-ot_session`（两者都形如 `<uuid>.<…>`，误判会打 `OAuthIssueAccessToken` 并得到 `VERIFY_USER_FAILED`）。
- 老账号（手里只有 2 小时 JWT）续期被拒时，只要自己那枚 JWT 还没过期就返回 `kept`，不再把还能用的账号标成已退出。
- `refreshLead` 10 分钟 → 30 分钟（2 小时 token 的续期窗口更宽，仍远小于 TTL，不会连续刷新）。

> 已有账号需要**重新扫码一次**才能拿到长效 `refreshToken`；重新扫码前的老账号保持旧行为（2 小时重扫）。

验证：`node --test` 247/247、`node scripts/check.mjs` 全绿、`node scripts/verify-release.mjs` 七门全过。

## 0.4.11 — 2026-12-14

- Cookie 登录改为 `api` + `password` prompt + `authorize()`，GUI/CLI 真正出现输入框，粘贴 `__Secure-ot_session` 即刻生效。
- 终局码（SESSION_EXPIRED / INVALID_REFRESH_TOKEN / OAUTH_SESSION_REQUIRED / TOKEN_EXPIRED）统一归一为 401 + X-Magpie-Sign-In: expired；429 优先于认证判定，不再误标 signIn。
- refreshLead 30min → 10min；JWT 不再误判为 ot_session；刷新失败返回 kept + 原因，终局失效才 expired。
- chat POST 关闭连接级自动重试；429 透传上游 Retry-After；SSE 的 DONE 帧整行锚定，CR-only/tail 正常收口。
- provider models 输出能力五类布尔写全、免费模型标 free:true；不编造 variants/rate/cost。
- 发布自检新增 scripts/verify-release.mjs 七项门；check.mjs 新增源码 U+FFFD / C0 控制字符扫描；同步 SPEC/README/registry 版本与字段。

验证：`node --test` 232/232、`node scripts/check.mjs` 全绿、`node scripts/verify-release.mjs` 七门全过。
## 0.4.10 — 2026-12-07

**插件改名为 `orcaterm`**（曾用显示名「腾讯 OrcaTerm TENCENT」，应用户要求）

- magpie 卡片标题、市场条目（registry-entry.json）、运行时 `PROVIDER_NAME` 统一改为 `orcaterm`；
  包名保持 `magpie-orcaterm`，provider id 保持 `orcaterm` —— 已有账号、路由组、模型配置无缝沿用。
- 同步清理旧账号链接：package.json 的 repository / bugs / homepage 与 README 的安装命令
  从 `cat-clash` 改为 `nircikt`。
- 自检放宽：`isDisplayName` 接受纯 ASCII 显示名（原强制 `<中文> <English>`），测试断言同步更新。

验证：`node --test` 231/231、`node scripts/check.mjs` 82/82（本节补上后应为 83/83）。

## 0.4.9 — 2026-12-06

**修掉「给任务只回一句就自动结束」—— 上游的 ask / review 信封被原样当 JSON 吐出去**

现象：给插件一个**任务**（「帮我查看服务器磁盘使用情况」），它回一句就 `finish_reason:stop`，
而且那一句常常是 JSON 开头（`{` / `"action"`），用户以为回答被截断。

根因（真凭据逆向上游，三组 prompt 实测 2026-12-06）：

| prompt | 上游信封 | 旧版行为 |
|---|---|---|
| 闲聊「介绍你自己」 | `{"action":"completion","thinking":…,"taskCompletion":"…"}` | ✅ 正常解包 |
| 任务「查看磁盘」 | `{"action":"ask","thinking":…,"question":"…","options":[…]}`，**无 taskCompletion** | ❌ `unwrapAnswer` 取不到 taskCompletion → **原样返回 JSON** |
| 任务「执行 df -h」 | `{"action":"review","tool":{"name":"orcaterm_list_connections",…}}`（要调 OrcaTerm 客户端工具） | ❌ 同上，且尾部信封被泄漏 |

三个独立缺陷：
1. `unwrapAnswer()` 只认 `taskCompletion`，对 ask / review 信封返回原文 → 客户端显示一坨 JSON。
2. `flushPrefix()` 的「半截开口」正则只覆盖到 `{"action"` 之前，遇到 `"action"` 的闭合引号
   就落到兜底分支**放行**，把信封头部推给客户端（流式下实测泄漏）。
3. `actionOf()` 只认 `ask|review|done`，漏了最常见的 `completion`，
   导致 `X-OrcaTerm-Action` 头从来不出现。

改法：
- 新增 `parseAnswerEnvelope()`：completion/done → `taskCompletion`；ask → `question` + `options`
  拼成「反问 + 可选：1./2./3.」；review + tool → 写成一句人话
  （说明该工具只在 OrcaTerm 客户端可用、纯 API 执行不了、请直接说明目标服务器）；`thinking` → `reasoning_content`。
- `flushPrefix()` 改用「**未闭合 JSON 对象**」检测（花括号深度 + 字符串状态机），
  与键名无关，任何信封开头都拦得住。
- `stripTrailingEnvelope()` 遇到 review + tool 不再简单砍掉，而是换成说明留在正文后。
- `actionOf()` 补上 `completion`；`collectCompletion()` 把 action 带回 loader 设置响应头。

验证（全部实测）：
- 任务型 → 正文是「〔需要 OrcaTerm 客户端工具 orcaterm_list_connections…〕这个工具只在
  OrcaTerm 官方客户端里可用…」，无 JSON 泄漏。
- 脚本型任务（写日志清理 bash 脚本）→ **2308 字完整回答**，带代码块与逐行讲解。
- 排障型任务 → 257 字排查计划 + 「可选：1. 先不连服务器，只给我排查命令清单 / 2. 连接服务器排查 / 3. 取消」。
- `node --test` 231/231（新增 4 条 ask/review 信封回归）、`node scripts/check.mjs` 83/83。

> 能力边界（实测得出，如实记录）：纯 API 接入**不能**执行 OrcaTerm 客户端的 MCP 工具
> （列连接、跑命令）。咨询、写作、写脚本、给方案这类纯文本任务完整可用；
> 需要真正登录服务器执行的任务，上游会请求工具，现在会明确告知而不是假装回答完。

## 0.4.8 — 2026-12-06

**修掉扫码登录时「the plugin host quit: exit status 1」—— 浏览器页面都起不来**

现象：点扫码登录，浏览器页面根本没启动，GUI 报 `the plugin host quit: exit status 1`。
日志里是 Bun 的 `error: socket hang up`（node:http 客户端未捕获）。

根因：magpie 的登录流程把全局代理 env 注入插件宿主（日志 `host starts with
HTTPS_PROXY=http://127.0.0.1:7897 ...`）。登录第一步 `startWechatLogin()` 用的 `httpFetch`
在有代理 env 时优先走 Bun 全局 fetch 经代理；代理抽风时 socket hang up 没人接 →
宿主进程退出，后面还没轮到 exchange。

改法：`src/net.mjs` 新增 `directJsonFetch`（node:https 显式 agent 强制直连、返回 fetch
兼容形状），`wechat.mjs` 的 `startWechatLogin` / `exchangeWechatCode` / `issueAccessToken`
/ `refreshOAuthToken` 默认 fetchImpl 全部改用它，彻底绕开 Bun fetch 的代理路径
（代理固化问题见陷阱 #24）。

验证：带 `HTTPS_PROXY=http://127.0.0.1:7897` 实测 `startWechatLogin()` **239ms 成功**
拿到 appid/state/redirect（修复前会 socket hang up 崩宿主）；`node --test` 227/227、
`node scripts/check.mjs` 83/83。四处加载点版本统一 0.4.8。

## 0.4.7 — 2026-12-06

**修掉扫码登录报「换 token 失败：登录会话已过期，请重新扫码」**

现象：微信扫码并手机确认后，登录窗口立刻报 `换 token 失败：登录会话已过期，请重新扫码`
（上游 `STATE_EXPIRED`），反复扫码都失败。

根因（真接口对照实验）：`/oauth/wechat/config` 签发的 `state` **一次性消费，不是时间过期** ——
同一 state 连打两次 exchange，第二次即 `STATE_EXPIRED`；另一新 state 等 30 秒再打仍有效。
`wechatScanCdp` 拦到微信回跳（code+state）后**无条件 `Fetch.continueRequest`** 放行，
浏览器加载 bridge 页时页面脚本拿同一个 state 又换了一次票，把它消费掉；
插件随后用这个已消费的 state 换 token → `STATE_EXPIRED`。代码注释写的
「code 只能用一次，别让浏览器发出去」与实际行为正好相反。

改法：
- 拦截到带 code 的回跳时**不再 continueRequest**（扣住请求，bridge 页拿不到 code），
  exchange 成功后窗口关闭、挂起请求随之取消；
- state 强制用 `authorize()` 时自己生成并塞进二维码的 `started.state`，不信回跳 URL 里的
  （可能被代理/CDP 改写）；
- `STATE_EXPIRED` 纳入 `FATAL_AUTH_RE`，残余失败也明确标 EXPIRED 而不是当网络错误重试。

验证：`node --test` 227/227、`node scripts/check.mjs` 83/83；修复已同步到装机目录
与 bun 安装缓存两处实际加载点。上游对照：新 state 首次 exchange → `INTERNAL_ERROR`（假 code，
state 有效），同 state 第二次 → `STATE_EXPIRED`。

## 0.4.6 — 2026-12-06

**修掉「微信扫码账号过期后一直用不了」：续期终局码被静默吞掉，宿主永远不知道要重登**

现象：微信扫码登录过的账号，隔几天后所有请求失败（`provider test` 报 8s 无响应 / 401），
账号卡片没有任何「需要重新登录」提示，用户反复扫码也没用，表现就是「插件一直用不了」。

根因（真凭据 + 上游逐接口实测 2026-12-06）：

1. 微信 OAuth 的 accessToken 有效期只有 2 小时（JWT `exp`）。上游 `OAuthRefreshToken`
   在过期后**永久**回 `SESSION_EXPIRED`（magpie issue #5080 实测 5h/8h/11h 全拒），
   只能重扫码；`OAuthIssueAccessToken` 只认真正的 `__Secure-ot_session` cookie，
   拿 OAuth JWT 当 session 换票回 `VERIFY_USER_FAILED | OAUTH_SESSION_REQUIRED`。
2. `wechat.mjs` 的 `issueFailure()` 只认 `NEED_UIN_AND_SKEY` / `VERIFY_*` / `10050000`，
   **不含 `SESSION_EXPIRED` / `INVALID_REFRESH_TOKEN` / `OAUTH_SESSION_REQUIRED` /
   `TOKEN_EXPIRED`**，把这四个终局码判成 `ISSUE_FAILED`。
3. `refreshAccount()` 的 catch 只对 `EXPIRED` 抛带 `signIn:"expired"` 的错误，
   `ISSUE_FAILED` 一律 `return mergeCreds(original, {})` **静默吞掉** ——
   宿主以为刷新成功，继续拿过期 token 打 `/assistant/chat` → `code 10050000` → 401，
   但账号不标重登、界面不提示，形成「一直用不了」。

改法：`issueFailure()` 的 FATAL 判据补上四个终局码（统一为 `FATAL_AUTH_RE`），
续期一旦拿到这些码就抛 `signIn:"expired"`，宿主据此在账号卡片标「需要重新登录」。

验证（数据均来自本机实测）：

- 修复前：`refreshAccount(真凭据)` 返回旧 creds、无 signIn；`provider test` 只有 401，
  宿主日志无任何 refresh 错误提示。
- 修复后：`refreshAccount(真凭据)` 抛 `Error{signIn:"expired"}`，message
  「登录态已失效（SESSION_EXPIRED）。请重新扫码登录」；`magpie provider test orcaterm`
  日志出现 `auth.refresh: 登录态已失效（SESSION_EXPIRED）。请重新扫码登录`。
- `node --test` 227/227（新增 4 条终局码回归测试），`node scripts/check.mjs` 全绿。

> 注意：这是**凭据生命周期**问题，不是协议适配 bug。上游既然在 token 过期后拒绝一切续期，
> 唯一正确的产品行为就是**尽早、明确地要求重扫码**，而不是静默重试。真要「不重扫」，
> 只有两条路：① 宿主定时保活（magpie ≥0.1.2858 已内置，账号闲置 2h 内会用掉 refresh）；
> ② 改用控制台 `uin`+`skey` 链路（有效期数天，但权限面是整个腾讯云控制台）。

## 0.4.5 — 2026-12-02

**额度卡片改为「免费」，并修掉一个会让插件宿主崩溃的路径**

现象：`magpie quota` 对本 provider 报 `the plugin host is gone` / `exit status 1`，
卡片显示「剩余额度未知」，**且崩溃后 provider 同时不可用**。

根因：额度接口 `DescribeUserBillingStatus` 走 `node:https` 直连时，响应头已到、读 body 时被
`socket hang up`。这个错误发生在 `directRequest` resolve 之后，`req.on("error")` 监听已被
清理，没人接 → `unhandled 'error'` → 宿主退出。对话接口不触发（它走的是流式读、路径不同）。

改法：`usage` 钩子**不再发任何网络请求**，静态返回 magpie 的 text 窗口
（`{ name, used: 0, remaining: 100, display: "免费 · 10 次/分钟", text: true }`，
与 chatbox-bulk / loomy 的写法一致）。

为什么这是如实的：这四个产品线的 AI 助手本来就是免费功能（套餐 `hunyuan_ai` 1000 次/月，
实测计数长期为 0，真实约束是 10 次/分的限流）。**不编任何数字**：text 窗口不带 `limit` / `unit`，
magpie 不会渲染成进度条。

- 未登录也返回同一窗口（产品事实，不依赖账号状态）
- 不解析凭据（`parseBilling` / `billingHeaders` / `csrfCode` 保留为纯函数，测试照旧）
- `tests/usage.test.mjs` 重写：8 条网络断言 → 6 条契约断言（静态 / 不碰网络 / 不读凭据）

验证：`node --test`、`node scripts/check.mjs` 全绿；`magpie quota` 不再报 host gone。

## 0.4.4 — 2026-12-02

### 文档

- 安装命令从本地路径改为 `magpie plugin add github:cat-clash/magpie-orcaterm`：本地路径安装的目录会被 magpie 清空（实测事故），且他人 clone 不到
- 新增「同一后端的其他 provider」互链表：四个插件共用 lightai 后端与额度池，可同时安装


**提速：定位「很久不出字」的真实开销，去掉两处白付的延迟**

实测（网关 `/v1/chat/completions` 流式，`curl -w time_starttransfer`）：

| 改动前 | 改动后 | 说明 |
|---|---|---|
| TTFB 恒为 3.0 秒 | 仍是 3.0 秒（宿主内） | 这 3 秒是 **宿主→代理的 CONNECT 握手 + 代理端远程 DNS**，不是插件逻辑 |
| 直连预算 3 秒 | 800 毫秒 | 宿主里直连连不出去，预算给大了就是每请求白等 |
| `connection: close` | 已去掉 | 它让 keepAlive 失效、每次多一次 TLS 握手，且对 ECONNRESET 无帮助 |

附带两处结构性改进：

- **传输偏好落盘**（`~/.magpie-orcaterm/net-state.json`）：magpie 每请求冷启动插件宿主
  （KNOWN_ISSUES 陷阱 #23），内存状态存不住 —— 之前粘性选择完全没生效。
- **DoH 解析 + IP 缓存**：本地 DNS 在宿主里不可用时，经 DoH 解析一次并缓存 IP，
  直连时连 IP、`Host` 与 SNI 仍用域名（漏 Host 会被 CDN 回 418，已踩过）。

结论（诚实版）：**上游首字延迟 5~20 秒才是「很久不出字」的大头**，插件侧只剩这 3 秒代理握手；
换一个延迟低的 Clash 节点能直接把这 3 秒压下来。

验证：`node --test` 225/225、`check` 83/83；流式 4 连测 TTFB 稳定 3.00–3.01 秒，无报错。

## 0.4.3 — 2026-12-01

**图标换成 OrcaTerm 官方 favicon（矢量内嵌）**

- 取自官网 `<link rel="icon">` 指向的 `favicon.d6ced2b3.svg`（`cloudcache.tencent-cloud.com/qcloud/orcaterm/website/`）
- 以 `data:image/svg+xml;base64,…` 内嵌进 `package.json` 的 `magpie.icon` 与 `src/context.mjs` 的 `ICON`
  （两处必须逐字一致：前者决定插件卡片，后者决定运行时）
- 6.3 KB SVG → 8.5 KB data URI，远低于 1 MB 上限；矢量在 24/32/48/64 px 下都清晰
- 顺手把那条只认 PNG 的测试放宽到 `data:image/(svg+xml|png)`：magpie 的 ownIcon 两种都收

验证：`node --test` 225/225、`check` 83/83；用 Chrome 渲染 24/32/48/64 四档截图确认无糊边。

## 0.4.2 — 2026-12-01

**`ORCATERM_LOGIN_MODE=console`：命令行也能切到控制台链路**

问题：magpie CLI 的 `magpie plugin login <provider> <method>` **只认 `type === "oauth"` 的那一条**方法，
而控制台会话方法是 `type: "auto"` —— 命令行根本喂不进去（`magpie: not an oauth method`），
只能开 GUI 点。

做法：`wechatMethod.authorize()` 里加一条委派 —— `ORCATERM_LOGIN_MODE=console` 时整条交给
控制台链路（复用 `qrMethod.authorize()`，读 `uin`/`skey`，有效期数天）。用法：

```powershell
$env:ORCATERM_LOGIN_MODE = "console"
magpie plugin login orcaterm oauth

```

另外记两条实测结论（都写进 README 了）：

- **微信 OAuth 的 token 不能自助续期**：到期后调 `OAuthRefreshToken` 返回 `RATE_LIMITED`，
  只能重扫码；有效期 2 小时。适合偶尔用、或对权限面敏感的场景。
- **控制台 cookie 有效期数天**、无需续期，代价是权限面等同整个腾讯云控制台。日常用建议这条。

验证：`node --test` 225/225、`check` 83/83；真机走网关 `POST /v1/chat/completions`
→ **3 秒**返回 `{"content":"收到"}`（对比 OAuth 链路 13.7 秒）。

## 0.4.1 — 2026-12-01

**微信 OAuth 链路彻底跑通：不再多换一次 JWT，账号只留一条**

真机结论（三次扫码定位）：

1. **扫码和 code 捕获一直是好的** —— 本地页 `postMessage` 与 CDP `Fetch.requestPaused` 两条路都拿到过 32 字符 code。
2. **坏在「换 JWT」这一步**：微信 OAuth 的 `accessToken` **本身就是 Bearer**
   （参考实现 ref-orcaterm 的 `bearerOf(auth)` 直接用它）。拿它去调 `OAuthIssueAccessToken`
   只会得到 `VERIFY_USER_FAILED | OAUTH_SESSION_REQUIRED` —— 这就是为什么白扫了两遍码。
3. 顺带修掉 `OAuthIssueAccessToken` 的 base：必须与签发 `ot_session` 同域（orcaterm.com）。

宿主网络抖动（ECONNRESET）这轮补完：

- `directRequest` 直连加 **3 秒预算**，超时即换宿主代理
- 回退目标从 `directFetch`（会剥代理，DNS 就废了）改成 `globalThis.fetch`（DNS 交给代理解析）
- `httpFetch` 整体最多 **3 轮**重试（直连优先 → 代理）；单次尝试在宿主里 30~70% 失败
- 新增 `ORCATERM_LOGIN_MODE=capture`：强制走本地扫码页（CDP 那条在某些环境渲染不出二维码）

上下文声明可调（回应「请求超出其 128K 上下文 · 已跳过」）：

- `ORCATERM_CONTEXT_TOKENS` 统一覆盖声明值；`ORCATERM_TRIM_CHARS` 覆盖裁剪阈值
- 128K 是参考实现共同声明的值，不是模型撑不住；上游服务端实测能吃约 120 万字符的请求体

验证：

- `node --test` 225/225、`node scripts/check.mjs` 83/83
- OAuth 账号直连上游 HTTP 200（1029 字符 JWT，4.4s）
- 走 magpie 网关真机：`POST /v1/chat/completions`、`model=orcaterm/deepseek-v4-flash`
  → 13.7s 返回 `{"content":"收到"}`（`finish_reason=stop`，信封已剥离）
- 账号库只剩一条：`OrcaTerm·微信`（`kind=oauth`，权限面仅 OrcaTerm，不含 CVM / 账单 / API 密钥）

## 0.4.0 — 2026-12-01

**定位并修掉「宿主内偶发 5 秒 ECONNRESET」—— 移植 directnet 直连层**

根因（两层，都不是插件业务逻辑的问题）：

1. **Bun 在启动阶段把代理配置固化进全局 fetch**，运行时 `delete process.env.HTTPS_PROXY` 无效。
   代理一抽风，本插件所有外发请求在约 5 秒后 `ECONNRESET`。
   实测对照：同一份代码、同一时刻，进程外 18/18 全通，宿主内 30~70% 被重置。
2. 改走 `node:https` 后又暴露第二层：**magpie 宿主进程里本地 DNS 解析失败**
   （`getaddrinfo ENOTFOUND lightai.cloud.tencent.com`），而进程外直连 HTTP 200。

修法：移植 cat-clash/magpie-marvis-final 的 `src/marvis/directnet.mjs` 为 `src/net.mjs`
（同一作者、同一类问题），并加一层自适应：

- 默认 `node:https` + **显式 agent** 直连（显式 agent 才能绕开 Node ≥24 的 `NODE_USE_ENV_PROXY`）
- 只在 `ENOTFOUND` / `EAI_AGAIN` 时**回退到 fetch + 剥代理变量**（DNS 交给代理解析）
- `ORCATERM_TRANSPORT=https|fetch` 可强制选择；`__setHttpFetchForTest` 给单测注入

验证：`node --test` 224/224、`check` 83/83；真机 6 连测 4/6，**失败形态已从 ECONNRESET 变成上游慢**
（`no answer in 14s`，magpie 自己的测试超时），说明连接层已修好。

## 0.3.0 — 2026-12-01

**微信 OAuth 链路真正打通（权限面仅 OrcaTerm）**

- 之前 `captureAuthorize` 把 `exchangeWechatCode` 拿到的 **ot_session 直接当 access** 存进 creds，
  而 loader 会把它当 `Authorization: Bearer` 打 `/assistant/chat` —— 上游不认（`NEED_UIN_AND_SKEY`），
  所以那条链路一直是「扫完码说登录成功、一请求就 401」。
- 现在补上缺的那一步：`ot_session` → `POST /cgi/api?action=OAuthIssueAccessToken` → **JWT**，
  `access` 放 JWT、`refresh` 放 ot_session（续期就是再换一次，不用重扫）。
- oauth 链路的请求头补 `x-product: orcaterm`（ref-dsh-proxy 的配方）。
- 方法顺序改为推荐序：`wechat`(oauth) → `cookie`(code) → `console`(auto) → `import`(auto)；
  控制台扫码从 `oauth` 降为 `auto`，并且**没有 Chromium 时明确报错并指向微信那条**，
  不再偷偷换成别的链路。

验证：`node --test` 224/224、`node scripts/check.mjs` 83/83；
真机 `GET https://orcaterm.com/oauth/wechat/config` 返回 `appid=wx56e519… state=ea357f73… redirect=/oauth/wechat/bridge`（协议通）。
扫码那一步需要人工，命令：`magpie plugin login orcaterm oauth`。

## 0.2.0 — 2026-12-01

**图片输入 + 上游动作信封剥离（真机验证通过）**

### 图片

- `files[]` 形状按 ref-dsh-proxy 的实测改为 `{ name, mimeType, bytes(裸 base64), details:{acp:{type:"image",mimeType}} }`；
  之前的 `{name,type,url}` 是错的 —— 上游只认 `bytes`，不认 `uri` 或远端 URL。
- 限额按实测：单张 10 MB、最多 10 张、总量 50 MB、MIME 白名单 png/jpeg/webp/gif；超出一律丢，不把请求撑爆。
- 模型门控改为**白名单**：只有 `DeepSeek-V4.1-Flash`、`Kimi-K3` 声明 `attachment: true`；
  `GLM-5.3` 收图直接 400、`Hy3` 收下但没视觉（实测），对它们主动丢图。

### 信封

- 上游把答案包进自己的 ACP 消息：`{"action":"completion","taskCompletion":"…"}`，
  有时还带 ```` ```json ```` 围栏。原样透给 OpenAI 客户端 = 用户看到一坨 JSON（kimi-k3 实测就是这样）。
- 新增 `unwrapAnswer` / `stripTrailingEnvelope` / `stripAnswerEnvelope`，流式与非流式共用；
  流式只在真出现信封开口时才刹车（普通回答的增量边界不变），围栏包的信封整体按住到流结束再判定。

### 验证

- `node --test` 223/223、`node scripts/check.mjs` 83/83
- 真机（本机 Pillow 生成「ORCA 42」PNG）：
  · `kimi-k3` → `ORCA 42`，无信封残留，6.7s
  · `deepseek-v4.1-flash` → `ORCA 42`，无信封残留，3.3s
  · `glm-5.3` → `files=0`（被门控丢掉），模型如实说看不到图
  · 非流式聚合同样返回 `ORCA 42`

## 0.1.2 — 2026-11-30

**真机链路按参考实现补齐 + 连接重置兜底（magpie 里 chat 从 33% 提到 75%+）**

- cookie 链路 URL 补上 skey 派生的 `csrfCode`（ref-orcaterm 的 DJB2 算法）；oauth 链路留空
- `maxConcurrency` 2 → 1：ref-orcaterm 明确「OrcaTerm 额度按账号共享，同时只能有一个在飞」
- 节流闸从固定 6 秒间隔改成**令牌桶**（容量=一分钟配额，按 `minIntervalMs` 回令牌）：
  允许瞬时突发、保住每分钟均值，不再让每二次请求白等 6 秒（撞上宿主 24 秒超时）
- 连接级错误（ECONNRESET/EPIPE/UND_ERR_SOCKET）重试 1 → **3 次**、退避 250→500→1000ms，
  参考 dsh-proxy 的 `maxRetries + 600*2^attempt`；HTTP 状态码（429/401）不重试
- 新增 `ORCATERM_DEBUG_FILE` 诊断日志（env 门控，记录 URL/头名/尝试次数）

实测证据（2026-11-30 本机）：「直连 10/10 全 200、magpie 内偶发 5.0s 整断连」——
失败发生在发出后 5.0–5.4 秒、连续尝试都在同一窗口，直连几乎不复现；
判断为宿主环境与上游之间的连接抖动，参考仓库（hey7195）同样标注「偶发空回复：上游抖动，重试即可」。
重试×3 后连测 8 次真机：6/8（此前 2/6、1/6）。

## 0.1.1 — 2026-11-30

**登录真的能用了：四处实测出来的 bug 一起修**

- **读不到 cookie**：`cookies()` 原来走 `Network.getCookies`（页面会话级），在真实 profile 上实测返回 **0 条**；浏览器级 `Storage.getCookies` 同一 profile 返回 59 条含 `uin`/`skey`。改为浏览器级优先、Network 版兜底。
- **读到也不认**：`pickConsoleCreds` 把 30 个腾讯域 cookie 拼成一条串再解析，而 `.cloud.tencent.com` 与 `.cloud.tencent.cn` 各有 `uin`/`skey` → 重复键被严格解析器判废。改为按名字精确取、按域名优先级挑。
- **skey 被判成占位符**：原字符集不含 `*` `@` `!`，而真实 skey（44 字符）会含这些。放宽为「不含空白 / 分号 / 引号」，另加独立占位符判据。
- **不再干等 300 秒**：实测 `orcaterm.ai/terminal` 只发 `ot_sid`，**铸不出** `__Secure-ot_session`（那条链路要 OrcaTerm 自己的微信 OAuth）。改为给 8 秒宽限，拿不到立即用控制台 cookie 返回。

验证：`node --test` 205/205，`node scripts/check.mjs` 83/83；端到端 `callback()` 返回 `kind=cookie`、access 68 字符、账号 `OrcaTerm·控制台`。

# 变更记录

格式：每个版本一节，`## <版本> — <日期>`。一节里三段，按「问题 / 做法 / 验证」写，
只写能被人复核的东西。不复述代码，不写「优化了体验」。

## 0.1.0 — 2026-11-30

### 问题

腾讯云 OrcaTerm（遨驰终端）内置 AI 助手没有公开接口文档，但它是本工作区里少数能拿到
稳定额度（`hunyuan_ai`，免费版 1000 次/月）的国产模型出口。要把它接进 magpie 当 provider，
必须自己解决四件事：

1. **鉴权面比想象中窄**。`/assistant/chat` 只认控制台 SSO 的 `uin` + `skey`；
   缺一个回 `NEED_UIN_AND_SKEY`，两个都在但值为假回 `VERIFY_SKEY_UIN_FAILED`。
   `Authorization: Bearer <ot_session>` 在这条路径上不被认。
2. **HTTP 状态码恒为 200**。限流（`code: 429`）、登录态失效（`code: 10050000`）、
   参数错全藏在 body 里，只看 status 的健康检查必然假绿。
3. **SSE 有三套正文来源**：`content`（增量）、`reasoningContent`（思考增量）、
   `fullContent`（**累计全文**）。第三套不换算成增量就会整段重复。
4. **文档与源码必然漂移**。端点、8096 这个输出上限、6000ms 这个间隔，改一次代码就
   要记得改一次 README；漏了没人发现，直到用户按文档配错。

### 做法

- 入口 `index.mjs` 只做装配，六个钩子分文件放 `src/hooks/`：
  `config`（静态 9 个模型，未登录也有）、`auth.methods`（三种签入方式）、
  `auth.refresh`（合并语义）、`auth.loader`（请求/SSE 翻译 + 错误分流 + 节流）、
  `auth.usage`（`hunyuan_ai` 额度）、`provider.models`。
- 入口只导出**一个**函数，其余挂在 `_internal` 对象上 —— magpie 把每个导出函数都当成一个插件。
- 凭据两代链路并存：`metadata.kind === "oauth"` 走 `Authorization: Bearer`，
  `kind === "cookie"` 走 `Cookie: uin=…; skey=…`。新链路（`__Secure-ot_session` →
  `OAuthIssueAccessToken` → 2 小时 JWT，可续期）为默认，旧链路只作兜底 —— 差别不只是
  过期时间，旧链路的权限面是整个腾讯云控制台。
- system 不再只拼进 `input.input`：上游有一个**未公开**的高优先级槽位 `emphasisPrompt`，
  内容被拼到服务端系统提示词后部，才压得过 OrcaTerm 的出厂人设。前缀方案留作兜底。
- 工具桥三档（`off` / `safe` 默认 / `all`）把客户端工具映射到上游原生工具名；
  上游实际意图（反问 / 请求执行 / 终答）与「哪些工具没映射上」通过
  `X-OrcaTerm-Action`、`X-OrcaTerm-Bridge`、`X-OrcaTerm-Unsupported-Tools` 三个响应头透出 ——
  不回显的话，反问会被客户端当成终答。
- `max_tokens` 超过 8096 自动夹紧、不发上游；超 20 万字符的 transcript **一次裁到 10 万**
  （不是裁到阈值边缘，免得每个请求都触发一次裁剪），`system` 永不丢；429 响应带
  `Retry-After`，magpie 才会换号而不是反复打同一个号。
- `scripts/check.mjs` 把上述约定写成断言：入口形状、`provider id`、模型数 = 9、
  README 的两个生成块与 `src/context.mjs` 逐字比对（正则抽值，**抽不到就 fail**，
  不静默兜底）。`--write` 按源码重写 README 的两张表，避免手抄。
- `INTEGRATION.md` 记录四个参考反代仓库（`dsh` / `py` / `go2` / `bridge`）加一个
  magpie 骨架（`mag`）的取舍：进了什么、为什么进，没进什么、为什么不进。

### 验证

```bash
node scripts/check.mjs     # 交付面自检（出口 0 = 全绿；项数看它自己打印）
node --test                # 纯单元测试，不联网
```

- 上述两条在 `windows-latest` 与 `ubuntu-latest` × node 22 上各跑一遍（`.github/workflows/ci.yml`）。
- 鉴权判据、HTTP 恒 200、三套 SSE 正文来源都是从上游实测返回里得出的，不是推断；
  实测时间与原始返回见 `SPEC.md` 第 1 节。
- 已知未覆盖：真凭据打一次上游（自检不联网）、429 真实命中、工具桥 `all` 档的远端语义。


