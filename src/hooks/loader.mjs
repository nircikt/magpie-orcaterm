// ④ auth.loader —— 请求热路径
//
// 一次聊天请求在这里的全部旅程：
//
//   OpenAI 请求体
//     → max_tokens 夹紧 8096（SPEC §3，超了上游直接 400）
//     → 超 20 万字符先 trimTranscript（丢最老轮次，system 不丢）
//     → toUpstreamBody（system 走 emphasisPrompt，不走 input.input 前缀）
//     → await pacer.wait(账号 key)（同账号最小间隔 6000ms，10 次/分钟）
//     → POST {CHAT_URL}  + Cookie: uin=…; skey=…（或 Authorization: Bearer，见下）
//     → 先偷看响应头几个字节：
//         · `{…}`  → JSON 错误信封（上游**HTTP 状态码恒 200**，错误在 body 里）
//         · `<…>`  → HTML 登录页 = 登录态失效
//         · `data:`→ SSE，翻译成 OpenAI chunk
//         · 空     → 显式 502「空流」，绝不静默空回复（铁律 4）
//
// ═══ 错误分流表（改这里之前先看一遍需求：宿主靠状态码和头决定行为）═══
//   未登录（无凭据 / getAuth 抛错） → 401 + X-Magpie-Sign-In: expired（本地判，不出网）
//   isRateLimit(信封)        → 429 + Retry-After（秒）        → magpie 标记账号冷却并换号
//   isAuthFailure(信封)      → 401 + X-Magpie-Sign-In: expired → 卡片提示重新登录
//   其它 JSON 信封           → classifyUpstream 归一的状态码（缺省 502）
//   其它非 2xx               → HTTP 状态透传（缺省 502）
//   非 SSE 纯文本 / HTML     → 502（HTML 登录页给 401 + expired）
//   网络异常 / DNS / 超时    → 502
//   客户端取消               → 499
//   上游空流 / 聚合出空正文  → 502（显式错误，不是空 200）
//
// ═══ 钩子形状：只有宿主契约一种 ═══
//   const { baseURL, apiKey, fetch } = await loaderHook(input, options)(getAuth)
//   两份线上跑通的实现都是这个形状（_audit/1111 loader.mjs:682-696、
//   _audit/ref-orcaterm index.mjs:2271-2272）。「按请求体发一次聊天」收在内部 `chatFetch`，
//   `fetch` 只是它的薄包装 —— 不再同时暴露「直调 (args) => Response」那套语义。
//
// ═══ 未登录：401 + X-Magpie-Sign-In: expired（**相对 1111 的有意改进**）═══
//   1111 在未登录时 `return {}`（_audit/1111/src/hooks/loader.mjs:644-691），结果是 magpie
//   看起来像「插件没配好」，用户不知道该干什么。这里改成 401 + 同一个响应头，
//   卡片上直接显示「需要重新登录」。响应头拼写与 1111 保持一致（`X-Magpie-Sign-In`）。
//
// ═══ 一条铁律：**loader 里绝不刷新 token** ═══
//   为什么：magpie 的契约是「宿主看 auth.refreshLead，到点自己调 auth.refresh，
//   并把返回的 access/refresh/expires 落库」。插件在 loader 里刷出来的新 token
//   **拿不到写回宿主的入口** —— 刷了也存不进去，下一次请求还是旧 token，于是每个
//   请求都要刷一次，既没用，又正好撞上「10 次/分钟」的节奏风控（实测会连续 429）。
//   该做的事是把 auth.refreshLead 设对（见 src/auth.mjs），把续期交给宿主。
//
// ═══ 凭据双链路（INTEGRATION §1.3，看 metadata.kind，不猜字段）═══
//   kind === "oauth"  → Authorization: Bearer <access>      （推荐：权限面只有 OrcaTerm）
//   kind === "cookie" → Cookie: uin=…; skey=…               （兜底：权限面是整个腾讯云控制台）
//   两条链路的凭据在协议上不通用（SPEC §1.2 实测：/chat 不认 Bearer ot_session），
//   所以不能「哪个字段有就用哪个」。

import { createHash, randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"

import {
  BASE_V1,
  CHAT_URL,
  CONTEXT_CHARS_LIMIT,
  DEFAULT_MODEL,
  MAX_TOKENS_CAP,
  MIN_REQUEST_INTERVAL_MS,
  TOOLS_BRIDGE,
  canonicalModelId,
  newConversationId,
} from "../context.mjs"
import { toUpstreamBody, trimTranscript } from "../body.mjs"
import { collectCompletion, translateSse } from "../wire.mjs"
import { classifyUpstream, isAuthCode, isAuthFailure, isRateLimit, redactUrl, toOpenAiError } from "../errors.mjs"
import { createPacer } from "../pacing.mjs"
import { httpFetch } from "../net.mjs"
import { csrfCode } from "../login/cookie.mjs"

// ── 上游常量（只在这里改）────────────────────────────────────────────
const UPSTREAM_ORIGIN = "https://orcaterm.cloud.tencent.com"
const UPSTREAM_REFERER = `${UPSTREAM_ORIGIN}/terminal`
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

/** 429 冷却兜底：上游权威 Retry-After 优先；拿不到才罚 60 秒（= 上游一分钟窗口） */
const PENALTY_MS = 60_000

/**
 * 从 HTTP 响应头 / 429 错误体里取上游权威的 Retry-After（秒）。
 * 支持整数秒与 HTTP-date；非法/缺失一律回退 60s。措辞只说「上游限流」，
 * 不提网关 failRate，避免把 429 放大成网关级重试。
 */
export function retryAfterSecOf(response, text) {
  let raw = ""
  try {
    raw = String(response?.headers?.get?.("retry-after") ?? "")
  } catch {
    raw = ""
  }
  if (!raw && text) {
    const parsed = safeCall(() => parseUpstreamText(text))
    if (parsed && typeof parsed === "object") {
      raw = String(parsed["retry-after"] ?? parsed.retryAfter ?? parsed.retry_after ?? "")
    }
  }
  raw = raw.trim()
  if (/^\d+$/.test(raw)) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
  } else if (raw) {
    const at = Date.parse(raw)
    if (Number.isFinite(at)) {
      const sec = Math.ceil((at - Date.now()) / 1000)
      if (sec > 0) return sec
    }
  }
  return PENALTY_MS / 1000
}

/**
 * 通知宿主「该重新登录了」，与 401 分支成对出现。
 * 拼写照 1111（_audit/1111/src/hooks/loader.mjs:687、:1258）：`X-Magpie-Sign-In`。
 */
const SIGN_IN_HEADER = "X-Magpie-Sign-In"

const SIGN_IN_HINT =
  "尚未登录腾讯云 OrcaTerm。推荐用「微信扫码登录」（ot_session，权限面只有 OrcaTerm）；" +
  "也可以粘贴控制台 cookie（uin=…; skey=…，权限面是整个腾讯云控制台）。"

/** 上游会话表上限：登录/会话多了不能无限涨 */
const SESSION_CAP = 64

// ── 小工具 ───────────────────────────────────────────────────────────

function envNumber(name) {
  const raw = String(process.env[name] ?? "").trim()
  if (raw === "") return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

// redactUrl 由 errors.mjs 提供（SPEC 铁律 6）：抹掉 URL 查询串，避免 csrfCode 之类的派生凭据进日志

/**
 * 上游 cookie 串 → `{ uin, skey, p_uin, p_skey }`。
 *
 * ⚠ 这是 usage.mjs 里同名函数的**副本**：文件白名单不许新建共享模块，
 *   而 usage 不该为 20 行解析去 import 整个热路径。**两处必须同时改**。
 */
export function parseCookiePair(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  const out = { uin: "", skey: "", p_uin: "", p_skey: "" }
  for (const part of text.split(/[;&\s]+/)) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim().toLowerCase()
    const v = part.slice(eq + 1).trim()
    if (k === "uin") out.uin = v
    else if (k === "skey") out.skey = v
    else if (k === "p_uin") out.p_uin = v
    else if (k === "p_skey") out.p_skey = v
  }
  if (!out.uin && out.p_uin) out.uin = out.p_uin
  if (!out.skey && out.p_skey) out.skey = out.p_skey
  return out.uin || out.skey ? out : null
}

/** JWT 一律 `eyJ` 开头（base64url 的 `{"`） */
function looksLikeJwt(value) {
  return /^eyJ[\w-]*\./.test(String(value ?? ""))
}

/**
 * 账号分桶 key。
 *
 * 为什么要哈希：这个 key 会进 pacer 的 Map，出错时也可能进日志/报错文案。
 * 把 uin/skey/token 直接当 key 等于把凭据抄了一份到内存表和错误信息里（SPEC §5.5）。
 * 用 sha256 前 16 位，同一账号稳定、不落明文。
 */
function bucketKey(kind, material) {
  return createHash("sha256").update(`${kind}:${String(material ?? "")}`).digest("hex").slice(0, 16)
}

/**
 * creds → 归一凭据；一个可用字段都没有 → null（= 未登录）。
 *
 * 形状（SPEC §4「loaderHook 拿到的 creds 形状」）：
 *   { type:"success", access, refresh, expires, accountId, uid,
 *     metadata: { kind:"oauth"|"cookie", openid?, uin?, skey? } }
 *
 * kind 缺失时按形状推断：`eyJ…` → oauth；含 `uin=`/`skey=` → cookie。
 */
export function credentialOf(auth) {
  if (!auth || typeof auth !== "object") return null
  const meta = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const access = String(auth.access ?? auth.key ?? meta.accessToken ?? "").trim()
  const declared = String(meta.kind ?? "").trim().toLowerCase()

  let kind = declared === "oauth" || declared === "cookie" ? declared : ""
  if (!kind) {
    if (looksLikeJwt(access)) kind = "oauth"
    else if (meta.uin && meta.skey) kind = "cookie"
    else {
      const pair = parseCookiePair(access)
      kind = pair?.uin && pair.skey ? "cookie" : access ? "oauth" : ""
    }
  }

  if (kind === "oauth") {
    const token = access || String(meta.accessToken ?? "").trim()
    if (!token) return null
    return {
      kind,
      token,
      uin: "",
      skey: "",
      p_uin: "",
      p_skey: "",
      identity: String(meta.openid ?? auth.uid ?? auth.accountId ?? ""),
      key: bucketKey("oauth", token),
    }
  }
  if (kind === "cookie") {
    const pair =
      meta.uin && meta.skey
        ? {
            uin: String(meta.uin),
            skey: String(meta.skey),
            p_uin: String(meta.p_uin ?? ""),
            p_skey: String(meta.p_skey ?? ""),
          }
        : parseCookiePair(access)
    if (!pair?.skey) return null
    return {
      kind,
      token: "",
      uin: pair.uin,
      skey: pair.skey,
      p_uin: pair.p_uin ?? "",
      p_skey: pair.p_skey ?? "",
      identity: String(meta.openid ?? auth.uid ?? pair.uin ?? ""),
      key: bucketKey("cookie", `${pair.uin}:${pair.skey}`),
    }
  }
  return null
}

/**
 * 归一凭据 → 上游鉴权头。
 *
 * ⚠ cookie 链路必须 uin + skey **成对**且都真实（SPEC §1.2）：
 *   只有 skey / 只有 p_uin+p_skey → NEED_UIN_AND_SKEY；假 skey → VERIFY_SKEY_UIN_FAILED。
 *   所以这里不造占位 uin。
 */
export function authHeaders(cred) {
  if (!cred) return {}
  if (cred.kind === "oauth") return { authorization: `Bearer ${cred.token}` }
  const parts = [`uin=${cred.uin}`, `skey=${cred.skey}`]
  if (cred.p_skey) parts.push(`p_skey=${cred.p_skey}`)
  if (cred.p_uin) parts.push(`p_uin=${cred.p_uin}`)
  return { cookie: parts.join("; ") }
}

/** 消息正文的纯文本（用于估算 transcript 字符数）*/
function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
  }
  return ""
}

function transcriptChars(messages) {
  let total = 0
  for (const message of messages) total += textOf(message?.content).length + 8 // +8 粗算 role/分隔开销
  return total
}

// ── 工具桥（三档，默认 safe）──────────────────────────────────────────

/**
 * 客户端工具 → 上游原生工具（表在 context.mjs，改范围去那里改）。
 *
 * ⚠ 上游**不执行**客户端声明的 function call，只认自己那套原生工具名
 *   （SPEC §3：工具执行降级成文本，工具由客户端在本机跑）。所以这里做的是
 *   「告诉模型上游有哪些原生工具，由客户端负责把原生工具信封翻译回本地执行」。
 *
 * ⚠ `all` 档默认关闭的原因：上游这些工具作用于 **OrcaTerm 连接的远端主机**，
 *   不等于调用方本地文件系统。把 Read/Write/Grep 桥过去，模型会以为自己在改本地文件，
 *   实际动的是远端机器 —— 这种"差一个语义"的破坏性操作不该是默认值。
 */
const TOOL_BRIDGE = TOOLS_BRIDGE ?? {}

/** `ORCATERM_TOOLS_BRIDGE`：off / safe（默认）/ all */
export function bridgeLevel(raw = process.env.ORCATERM_TOOLS_BRIDGE) {
  const text = String(raw ?? "").trim().toLowerCase()
  if (text === "all") return "all"
  if (text === "off" || text === "0" || text === "false" || text === "none") return "off"
  return "safe"
}

/** 工具清单 → 桥接计划（每条都给出来源，客户端靠它回译）*/
function buildToolPrompt(mapped) {
  if (!mapped.length) return ""
  return [
    "以下是本次会话可用的上游原生工具（它们作用于 OrcaTerm 连接的远端主机，不是调用方本机）：",
    ...mapped.map((m) => `- ${m.to}：对应调用方的 ${m.from} 工具`),
    "需要执行时请按上游原生工具信封调用，不要输出 OpenAI function call。",
  ].join("\n")
}

/**
 * @param {any} tools OpenAI `tools[]`
 * @param {string} [level]
 * @returns {{ level: string, mapped: Array<{from: string, to: string}>, unsupported: string[], toolPrompt: string }}
 */
export function bridgePlan(tools, level = bridgeLevel()) {
  const names = (Array.isArray(tools) ? tools : [])
    .map((tool) => String(tool?.function?.name ?? tool?.name ?? "").trim())
    .filter(Boolean)
  const map = level === "off" ? {} : (TOOL_BRIDGE[level] ?? {})
  const mapped = []
  const unsupported = []
  for (const name of names) {
    const target = map[name]
    if (target) mapped.push({ from: name, to: target })
    else unsupported.push(name)
  }
  return { level, mapped, unsupported, toolPrompt: buildToolPrompt(mapped) }
}

// ── 请求构造 ─────────────────────────────────────────────────────────

/**
 * OpenAI 请求体 → 归一后的请求体（夹紧 + 裁剪 + 模型归一）。
 *
 * 纯函数（不碰网络、不碰凭据），测试直接打这里。
 */
export function prepareChat(args = {}) {
  const body = { ...(args && typeof args === "object" ? args : {}) }

  // 模型归一：别名 / 展示名 / 裸 id → wire id（未知原样，别拦上游新模型）
  const requested = String(body.model ?? "").trim()
  const model = requested ? canonicalModelId(requested) : DEFAULT_MODEL
  body.model = model

  // max_tokens 夹紧：超 8096 不发上游（SPEC §3）
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    const value = body[key]
    if (value === undefined || value === null || value === "") continue
    const n = Number(value)
    if (Number.isFinite(n) && n > MAX_TOKENS_CAP) body[key] = MAX_TOKENS_CAP
  }

  // 超 20 万字符先裁最老轮次：上游有效上下文 ~200k 字符，超了会丢中间或直接失败
  const messages = Array.isArray(body.messages) ? body.messages : []
  let dropped = 0
  if (transcriptChars(messages) > CONTEXT_CHARS_LIMIT) {
    const trimmed = trimTranscript(messages, { limitChars: CONTEXT_CHARS_LIMIT, keepTurns: 8 })
    if (Array.isArray(trimmed?.messages)) {
      body.messages = trimmed.messages
      dropped = Number(trimmed.dropped) || 0
    }
  }

  const bridge = bridgePlan(body.tools)
  return {
    model,
    body,
    dropped,
    bridge,
    stream: body.stream === true || body.stream === "true",
    includeUsage: body?.stream_options?.include_usage === true,
  }
}

/** 账号 → 上游会话（conversationId 必须形如 `cid-<uuid>-orcaterm`，SPEC §1.1）*/
function sessionFor(sessions, key, sessionId) {
  const mapKey = `${key}:${String(sessionId ?? "").trim() || "default"}`
  let session = sessions.get(mapKey)
  if (!session) {
    if (sessions.size >= SESSION_CAP) sessions.clear()
    session = { conversationId: newConversationId() }
    sessions.set(mapKey, session)
  }
  return session
}

/** 归一请求体 → 上游请求体（system 走 emphasisPrompt，见 INTEGRATION §1.2）*/
function buildUpstream(prepared, session, cred) {
  const upstream = toUpstreamBody(prepared.body, {
    conversationId: session.conversationId,
    userId: String(cred?.identity ?? ""),
    toolPrompt: prepared.bridge.toolPrompt,
  })
  const out = upstream && typeof upstream === "object" ? upstream : {}

  // 上游把模型名放在 user.setting.model（不是 body.model）—— 兜一道，
  // 免得 toUpstreamBody 没写这一格时上游按默认模型回，模型看起来"选不生效"
  if (out.user && typeof out.user === "object") {
    out.user.setting = { ...(out.user.setting ?? {}), model: prepared.model }
  }

  // input.id 必须是 uuid v4（形状有硬校验，SPEC §1.1），x-seqid 用同一个值
  if (!out.input || typeof out.input !== "object") out.input = {}
  if (typeof out.input.id !== "string" || out.input.id.trim() === "") out.input.id = randomUUID()
  return out
}

// ── 响应分流 ─────────────────────────────────────────────────────────

function defaultType(status) {
  if (status === 401) return "authentication_error"
  if (status === 429) return "rate_limit_error"
  if (status === 499) return "client_closed"
  return "upstream_error"
}

function errorResponse(status, message, { type, code, signIn, retryAfterSec } = {}) {
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (signIn) headers[SIGN_IN_HEADER] = signIn
  // 429 必须带 Retry-After，否则宿主只当"临时错误"反复打同一个号（INTEGRATION §1.7）
  if (retryAfterSec) headers["retry-after"] = String(Math.max(1, Math.round(retryAfterSec)))

  const kind = type ?? defaultType(status)
  let payload
  try {
    payload = toOpenAiError({ status, message, type: kind, code: code ?? kind })
  } catch {
    payload = undefined
  }
  if (!payload || typeof payload !== "object" || typeof payload.error !== "object" || payload.error === null) {
    payload = { error: { message, type: kind, code: code ?? kind } }
  }
  if (!payload.error.message) payload.error.message = message
  return new Response(JSON.stringify(payload), { status, headers })
}

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

function safeCall(fn, fallback = undefined) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

/** 上游响应体 → 对象（JSON）或原字符串（纯文本）*/
function parseUpstreamText(text) {
  const trimmed = String(text ?? "").trim()
  if (trimmed === "") return ""
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return trimmed
  return safeCall(() => JSON.parse(trimmed), trimmed)
}

function messageOf(info, text) {
  const raw = typeof info?.message === "string" && info.message.trim() ? info.message.trim() : ""
  if (raw) return redactUrl(`OrcaTerm: ${raw}`)
  const slice = String(text ?? "").trim().slice(0, 300)
  return redactUrl(slice ? `OrcaTerm 返回错误：${slice}` : "OrcaTerm 返回了无法识别的错误响应")
}

/**
 * 上游错误 → OpenAI 错误响应。**分流表的实现就在这里**。
 *
 * @param {string} text 上游响应体原文
 * @param {{ httpStatus?: number, onRateLimit?: () => void, retryAfterSec?: number,
 *           retryHint?: boolean }} [hint]
 */
export function failureResponse(text, hint = {}) {
  const { httpStatus = 0, onRateLimit, retryAfterSec, retryHint } = hint
  const payload = parseUpstreamText(text)
  const structured = payload !== null && typeof payload === "object"

  // 终局认证码与旧特征串共用一个判定：HTTP200 信封在这里就能命中，不靠 classifyUpstream 的兜底。
  // 429 优先：限流体里的 invalid/expired 是窗口票据文案，不是账号登录失效，绝不标 expired。
  const limited = safeCall(() => isRateLimit(payload), false) === true
  const authFailed = !limited && (
    safeCall(() => isAuthCode(payload), false) === true ||
    safeCall(() => isAuthFailure(payload), false) === true
  )
  const info = safeCall(() => classifyUpstream(payload), undefined) ?? {}

  if (authFailed) {
    return errorResponse(401, messageOf(info, text), {
      code: "sign_in_expired",
      type: "authentication_error",
      signIn: "expired",
    })
  }

  if (limited) {
    // 打满 = 200 + {"code":429}（SPEC §3）。先罚这个账号的 pacer，再回 429 + Retry-After
    if (typeof onRateLimit === "function") safeCall(onRateLimit)
    // 措辞只说「上游限流」，按上游权威 Retry-After 透传；不提网关 failRate，
    // 免得 magpie/网关把它当指数重试放大器。
    const message = retryHint
      ? "OrcaTerm: 上游限流（rate limit），请按 Retry-After 后再试；这不是余额不足或网关级放大器信号。"
      : messageOf(info, text)
    return errorResponse(429, message, {
      code: "rate_limited",
      type: "rate_limit_error",
      retryAfterSec: retryAfterSec ?? PENALTY_MS / 1000,
    })
  }

  const classified = Number(info?.status)
  const classifiedOk = Number.isFinite(classified) && classified >= 400 && classified <= 599
  const httpOk = Number.isFinite(httpStatus) && httpStatus >= 400 && httpStatus <= 599
  // 「其它非 2xx 透传」：结构化错误信封用归类结果，裸 HTTP 错误用上游自己的状态码
  const status = structured && classifiedOk ? classified : httpOk ? httpStatus : classifiedOk ? classified : 502

  return errorResponse(status, messageOf(info, text), {
    code: typeof info?.code === "string" && info.code ? info.code : "upstream_error",
    type: typeof info?.type === "string" && info.type ? info.type : undefined,
    signIn: info?.signIn,
  })
}

// ── 响应体读取：先偷看头部字节，再原样接回去 ─────────────────────────

const EMPTY_BYTES = new Uint8Array(0)

function toBytes(value) {
  if (!value) return EMPTY_BYTES
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (typeof value === "string") return new TextEncoder().encode(value)
  return EMPTY_BYTES
}

function concatBytes(list) {
  const total = list.reduce((n, b) => n + b.byteLength, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const b of list) {
    out.set(b, at)
    at += b.byteLength
  }
  return out
}

function hasVisible(text) {
  return /[^\s\uFEFF]/.test(String(text ?? ""))
}

/** 头部几字节判定响应类型 */
export function headKind(text) {
  const trimmed = String(text ?? "").replace(/^\uFEFF/, "").trimStart()
  if (trimmed === "") return "empty"
  const first = trimmed[0]
  if (first === "{") return "json"
  if (first === "<") return "html"
  if (/^(data|event|id)\b/.test(trimmed) || first === ":") return "sse"
  return "text"
}

/**
 * 从首帧里读上游的 action 标记（客户端靠它区分「最终答案」和「反问」）。
 *
 * 实测（2026-12-06）上游的四种 action：
 *   completion —— 正常答案（taskCompletion 有内容）
 *   ask        —— 反问 + 选项（任务型请求的默认行为，**没有 taskCompletion**）
 *   review     —— 待复核的执行计划
 *   done       —— 收尾
 * 旧版只认 ask|review|done，把最常见的 completion 漏掉了。
 */
export function actionOf(text) {
  const match = /"action"\s*:\s*"?\s*(completion|ask|review|done)\b/i.exec(String(text ?? ""))
  return match ? match[1].toLowerCase() : ""
}

/**
 * 偷看响应体开头（直到出现第一个非空白字符）。
 *
 * 为什么必须偷看：上游错误是 **HTTP 200 + JSON 信封**（SPEC §1.2），
 * 只看 status 会把错误当正常流交给 wire 翻译，最后变成"空回复"。
 */
async function peekBody(res) {
  const body = res?.body
  if (!body || typeof body.getReader !== "function") {
    // 非标准响应（测试桩 / body 已被消费）：退化成整段文本
    let text = ""
    try {
      text = typeof res?.text === "function" ? await res.text() : ""
    } catch {
      text = ""
    }
    return { chunks: text ? [new TextEncoder().encode(text)] : [], reader: null, head: text }
  }

  const reader = body.getReader()
  const chunks = []
  const decoder = new TextDecoder()
  let head = ""
  let ended = false
  for (;;) {
    let step
    try {
      step = await reader.read()
    } catch {
      ended = true
      break
    }
    if (step.done) {
      ended = true
      break
    }
    const bytes = toBytes(step.value)
    if (bytes.byteLength) {
      chunks.push(bytes)
      head += decoder.decode(bytes, { stream: true })
    }
    if (hasVisible(head)) break
  }
  if (ended) {
    head += decoder.decode()
    return { chunks, reader: null, head }
  }
  return { chunks, reader, head }
}

/** 把偷看过的字节 + 剩余流接回去，得到一个完整的原始字节流 */
function replayStream(peeked) {
  const buffered = [...peeked.chunks]
  let reader = peeked.reader
  return new ReadableStream({
    start(controller) {
      for (const bytes of buffered) {
        if (bytes.byteLength) controller.enqueue(bytes)
      }
      if (!reader) controller.close()
    },
    async pull(controller) {
      if (!reader) {
        controller.close()
        return
      }
      try {
        const step = await reader.read()
        if (step.done) {
          controller.close()
          return
        }
        const bytes = toBytes(step.value)
        if (bytes.byteLength) controller.enqueue(bytes)
      } catch (err) {
        controller.error(err)
      }
    },
    cancel(reason) {
      try {
        reader?.cancel?.(reason)
      } catch {
        /* 已经断了 */
      }
      reader = null
    },
  })
}

/** 读干整个响应体 → 文本（用于 JSON 信封）*/
async function drainText(peeked) {
  const chunks = [...peeked.chunks]
  if (peeked.reader) {
    try {
      for (;;) {
        const step = await peeked.reader.read()
        if (step.done) break
        const bytes = toBytes(step.value)
        if (bytes.byteLength) chunks.push(bytes)
      }
    } catch {
      /* 断了就用已读到的部分 */
    }
  }
  return new TextDecoder().decode(concatBytes(chunks))
}

async function safeText(res) {
  try {
    return typeof res?.text === "function" ? await res.text() : ""
  } catch {
    return ""
  }
}

/** 非流式结果里有没有正文（空回复不许静默 200，铁律 4）*/
function hasVisibleContent(completion) {
  const choice = Array.isArray(completion?.choices) ? completion.choices[0] : null
  const message = choice?.message ?? {}
  const content = typeof message.content === "string" ? message.content : ""
  const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : ""
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  return content.trim() !== "" || reasoning.trim() !== "" || toolCalls.length > 0
}

function bridgeHeaders(bridge, action) {
  const headers = {}
  if (bridge?.level) headers["x-orcaterm-bridge"] = bridge.level
  if (bridge?.unsupported?.length) headers["x-orcaterm-unsupported-tools"] = bridge.unsupported.join(",")
  if (action) headers["x-orcaterm-action"] = action
  return headers
}

/** `init.body` 可能是字符串 / 字节 / 对象（magpie 传的是 JSON 字符串）*/
export function parseInitBody(body) {
  if (body === undefined || body === null) return {}
  if (typeof body === "object" && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) return body
  const text = typeof body === "string" ? body : new TextDecoder().decode(toBytes(body))
  return safeCall(() => JSON.parse(text), {})
}

// ── 主流程 ───────────────────────────────────────────────────────────

async function penalize(state, cred) {
  if (!state?.pacer || !cred?.key) return
  safeCall(() => state.pacer.penalize(cred.key))
}

/**
 * 调试日志（只在 `ORCATERM_DEBUG_FILE` 设了才写）。
 *
 * 放在模块级而不是 handleChat 里：chatFetch 的兜底 catch 也要用它，
 * 而那个 catch 在 handleChat 之外（2026-12-14 修宿主崩溃时踩到的）。
 */
function debugLog(line) {
  const f = process.env.ORCATERM_DEBUG_FILE
  if (!f) return
  try {
    appendFileSync(f, `[${new Date().toISOString()}] ${line}\n`)
  } catch {
    /* 调试日志失败不影响业务 */
  }
}

async function handleChat(args, creds, state) {
  const body = args && typeof args === "object" ? args : {}
  const cred = credentialOf(creds)
  if (!cred) {
    // 未登录：明确 401 + 重新登录信号。
    // ⚠ 这是**相对 1111 的有意改进**：1111 在这里 `return {}`，magpie 会把它当成
    //   「插件没配好」而不是「需要登录」，用户不知道该干什么。这里用 401 + 同一个
    //   `X-Magpie-Sign-In: expired` 头，卡片直接显示「需要重新登录」。
    return errorResponse(401, SIGN_IN_HINT, { code: "sign_in_required", signIn: "expired" })
  }

  const prepared = prepareChat(body)
  const session = sessionFor(state.sessions, cred.key, body.sessionID ?? body.session_id)
  const upstream = buildUpstream(prepared, session, cred)

  const headers = {
    accept: "text/event-stream",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    "content-type": "application/json",
    origin: UPSTREAM_ORIGIN,
    referer: UPSTREAM_REFERER,
    "user-agent": USER_AGENT,
    // x-seqid 是**本次请求**的 id（不是会话 id），与 input.id 同一个值
    "x-seqid": upstream.input.id,
    ...authHeaders(cred),
    // oauth 链路（JWT）要带 x-product，上游据此识别产品线；cookie 链路不需要
    ...(cred.kind === "oauth" ? { "x-product": "orcaterm" } : {}),
  }

  // 节流：同账号最小间隔 6000ms（10 次/分钟）。minIntervalMs=0 时整段跳过（测试/压测用）
  if (state.minIntervalMs > 0) {
    try {
      await state.pacer.wait(cred.key)
    } catch {
      /* pacer 自己出错不该拦请求 */
    }
  }

  const signal = state.signal ?? body.signal
  let res
  // cookie 链路必须带 skey 派生的 csrfCode（ref-orcaterm 的配方）；oauth 链路没有 skey，留空
  const chatUrl = CHAT_URL.replace(
    /csrfCode=[^&]*/,
    `csrfCode=${cred.kind === "cookie" ? csrfCode(cred.skey) : ""}`,
  )
  // GET /models 等计费 POST 之外已核实的只读路才允许连接级自动重试；
  // chat POST 一律关重试（保守策略），避免重发产生双倍计费/副作用。
  const RETRYABLE = /ECONNRESET|ECONNREFUSED|EPIPE|UND_ERR_SOCKET|socket connection was closed|fetch failed/i
  void RETRYABLE // 保留给将来只读 GET 出口复用；chat POST 路径绝不进入重试分支
  const MAX_FETCH_ATTEMPTS = 1 // chat POST：绝不连接级自动重试
  for (let attempt = 1; ; attempt++) {
    try {
      if (process.env.ORCATERM_DEBUG_FILE) {
        debugLog(
          `fetch attempt=${attempt} url=${chatUrl.split("?")[0]} bodyBytes=${JSON.stringify(upstream).length} ` +
            `stream=${JSON.stringify(upstream).includes('"stream":true')} ` +
            `headers=${Object.keys(headers).join(",")} cookieLen=${String(headers.cookie ?? "").length} ` +
            `signalAborted=${Boolean(signal?.aborted)}`,
        )
      }
      res = await httpFetch(chatUrl, {
        method: "POST",
        // ⚠ 不要加 connection: close —— 实测它对 ECONNRESET 没有帮助，
        //   却让 node:https 的 keepAlive agent 失效、每次请求多一次 TLS 握手
        //   （2026-12-02 用户实测「很久不出字」，一部分就是每次重握手的开销）。
        headers,
        body: JSON.stringify(upstream),
        signal,
      })
      break
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") {
        return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
      }
      debugLog(`fetch threw attempt=${attempt} name=${err?.name} msg=${String(err?.message ?? err).slice(0, 300)}`)
      // chat POST 不重试：任何网络错误都直接 502，把决定权交回宿主/用户。
      return errorResponse(502, redactUrl(`连接 OrcaTerm 失败（attempt=${attempt}/${MAX_FETCH_ATTEMPTS} · build=r4）：${err?.message ?? err}`), {
        code: "upstream_unreachable",
      })
    }
  }

  if (!res || typeof res !== "object") {
    return errorResponse(502, "上游没有返回响应对象。", { code: "upstream_unreachable" })
  }

  // 上游正常路径恒 200；真出现非 2xx 时按分流表处理
  if (res.ok === false) {
    const text = await safeText(res)
    return failureResponse(text, {
      httpStatus: Number(res.status) || 0,
      onRateLimit: () => penalize(state, cred),
      retryAfterSec: retryAfterSecOf(res, text),
      retryHint: Number(res.status) === 429,
    })
  }

  const peeked = await peekBody(res)
  const kind = headKind(peeked.head)
  const onRateLimit = () => penalize(state, cred)

  if (kind === "empty") {
    return errorResponse(502, "OrcaTerm 返回了空响应（不是 SSE 流）。可能是上游故障或凭据被静默拒绝。", {
      code: "upstream_empty",
    })
  }

  if (kind === "json") {
    const text = await drainText(peeked)
    const payload = parseUpstreamText(text)
    // 极少数代理层会直出 JSON 补全体：有 choices 就原样透传
    if (payload && typeof payload === "object" && Array.isArray(payload.choices)) {
      return jsonResponse(200, payload, bridgeHeaders(prepared.bridge, actionOf(text)))
    }
    return failureResponse(text, { httpStatus: Number(res.status) || 0, onRateLimit, retryAfterSec: retryAfterSecOf(res, text) })
  }

  if (kind === "html") {
    const text = await drainText(peeked)
    return failureResponse(text, {
      httpStatus: 0,
      onRateLimit,
      retryAfterSec: retryAfterSecOf(res, text),
    })
  }

  if (kind !== "sse") {
    const text = await drainText(peeked)
    return failureResponse(text, { httpStatus: Number(res.status) || 0, onRateLimit, retryAfterSec: retryAfterSecOf(res, text) })
  }

  // 意图头：上游可能用响应头 `x-orcaterm-action` 直接告知（ask=反问 / review / done），
  // 拿不到再退到「首帧里有没有 action 字段」。这个值要出现在给客户端的响应头上，
  // 所以必须在开始消费流**之前**定下来 —— 流式响应一旦开写就没法补头了。
  const headerAction = String(res.headers?.get?.("x-orcaterm-action") ?? "").trim().toLowerCase()
  const action = /^(ask|review|done)$/.test(headerAction) ? headerAction : actionOf(peeked.head)
  const extra = bridgeHeaders(prepared.bridge, action)

  // wire 的 onAction 是从「上游响应对象的 headers」上读的（见 wire.notifyAction），
  // 所以这里把「偷看过的字节流 + 意图头」重新包成一个 Response 交给它。
  const upstreamResponse = new Response(replayStream(peeked), {
    headers: action ? { "x-orcaterm-action": action } : {},
  })

  if (prepared.stream) {
    let sse
    try {
      sse = translateSse(upstreamResponse, {
        model: prepared.model,
        includeUsage: prepared.includeUsage,
      })
    } catch (err) {
      return errorResponse(502, redactUrl(`翻译上游 SSE 失败：${err?.message ?? err}`), { code: "wire_error" })
    }
    const payload = typeof sse === "string" ? sse : sse.pipeThrough(new TextEncoderStream())
    return new Response(payload, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...extra,
      },
    })
  }

  let completion
  try {
    completion = await collectCompletion(upstreamResponse, { model: prepared.model })
  } catch (err) {
    if (signal?.aborted) return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
    // collectCompletion 在「空流 / 只有结束标记 / 流里 [ERROR]」时会带 statusCode 抛出来，
    // 那就是归一后的上游错误：按分流表走，别一律压成 502 把 401/429 的信息丢掉。
    const status = Number(err?.statusCode)
    if (Number.isFinite(status) && status !== 502 && status >= 400 && status <= 599) {
      const signIn = err?.signIn === "expired" ? "expired" : undefined
      const status429 = status === 429
      return errorResponse(status, redactUrl(String(err?.message ?? err)), {
        code: status429 ? "rate_limited" : signIn ? "sign_in_expired" : "upstream_error",
        type: typeof err?.type === "string" ? err.type : undefined,
        signIn,
        ...(status429 ? { retryAfterSec: retryAfterSecOf(res, "") } : {}),
      })
    }
    return errorResponse(502, redactUrl(`聚合上游 SSE 失败：${err?.message ?? err}`), { code: "wire_error" })
  }

  if (!hasVisibleContent(completion)) {
    return errorResponse(502, "上游流里没有任何正文（空回复）。这类响应通常是凭据被拒或上游故障，请查看 magpie 日志。", {
      code: "upstream_empty",
    })
  }

  const completionAction =
    typeof completion?.action === "string" ? String(completion.action).toLowerCase() : action
  return jsonResponse(200, completion, bridgeHeaders(prepared.bridge, completionAction))
}

/**
 * 最小间隔：`options.minIntervalMs` → `ORCATERM_MIN_INTERVAL_MS` → SPEC 默认 6000ms。
 * 显式 0 表示不节流（单元测试用），不是"没配"。
 */
function resolveMinInterval(options = {}) {
  const raw = options?.minIntervalMs
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return envNumber("ORCATERM_MIN_INTERVAL_MS") ?? MIN_REQUEST_INTERVAL_MS
}

/**
 * loader 钩子 —— **只有一种形状**：宿主契约。
 *
 *   const { baseURL, apiKey, fetch } = await loaderHook(input, options)(getAuth)
 *
 * 为什么只留这一种：两份线上跑通的实现都是它（_audit/1111 loader.mjs:682-696、
 * _audit/ref-orcaterm index.mjs:2271-2272），SPEC §4 早先写的 `async (args) => Response`
 * 是猜的形状，已废弃。两套语义并存会让装配层二选一、读代码的人二选一，
 * 所以「按请求体发一次聊天」这件事被收成内部函数 `chatFetch`，`fetch` 只是它的薄包装。
 *
 * `apiKey` 是占位：上游只认 cookie / Bearer，但这个字段不能为空，否则宿主会当成
 * 「没配 key」的 provider。
 */
export function loaderHook(input = {}, options = {}) {
  const minIntervalMs = resolveMinInterval(options)
  const state = {
    minIntervalMs,
    pacer: createPacer({ minIntervalMs, penaltyMs: PENALTY_MS }),
    sessions: new Map(),
  }

  return async (getAuth) => {
    // 宿主一定传函数（auth.getAuth 的返回）；直调场景可能给对象或什么都不给，
    // 这里容忍但不改变语义：**凭据来源只有一个**，拿不到就按未登录处理。
    const authSource =
      typeof getAuth === "function"
        ? getAuth
        : async () => getAuth ?? input?.auth ?? input?.creds ?? input?.getAuth?.() ?? null

    /**
     * 一次聊天请求：OpenAI 请求体进，标准 Response 出。
     * 这是热路径的**唯一**入口，`fetch` 只负责把 (target, init) 拆成请求体。
     */
    const chatFetch = async (reqBody, signal) => {
      // getAuth 抛错 = 未登录（不能让异常冒到宿主的 SDK 里，那会被当成插件崩了）
      let auth = null
      try {
        auth = (await authSource()) ?? null
      } catch {
        auth = null
      }
      // ⚠ 外层兜底：handleChat 内部任何未捕获的异常（尤其是读上游首包时 socket 被
      //   上游 RST 掉的 ECONNRESET）都会以 reject 的形式冒到宿主 SDK —— 在 Bun 里那
      //   直接是一个**未处理的 promise 拒绝**，插件宿主整个退出（2026-12-14 实测：
      //   `magpie provider test orcaterm` → `the plugin host quit: exit status 1`，
      //   trace 只有 node:_http_client destroyRequestOnSocketNT / socket hang up）。
      //   这里一律转成 502 信封，宿主看到的是「这次请求失败」，不是「插件崩了」。
      try {
        return await handleChat(reqBody && typeof reqBody === "object" ? reqBody : {}, auth, { ...state, signal })
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") {
          return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
        }
        const msg = String(err?.message ?? err ?? "未知错误")
        debugLog(`chatFetch threw name=${err?.name} msg=${msg.slice(0, 300)}`)
        const signIn = err?.signIn === "expired" ? "expired" : undefined
        return errorResponse(502, `OrcaTerm 请求失败：${msg.slice(0, 300)}`, {
          code: /socket hang up|ECONNRESET|other side closed/i.test(msg) ? "upstream_reset" : "upstream_error",
          ...(signIn ? { signIn } : {}),
        })
      }
    }

    return {
      baseURL: BASE_V1,
      apiKey: "orcaterm",
      // target 被忽略：本插件只有一个出口（CHAT_URL，见 context.mjs）
      fetch: (target, init) => chatFetch(parseInitBody(init?.body), init?.signal ?? target?.signal),
    }
  }
}

// 供测试引用（不是钩子）
export const _internal = { TOOL_BRIDGE, PENALTY_MS, UPSTREAM_ORIGIN, SESSION_CAP }
