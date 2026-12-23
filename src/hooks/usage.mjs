// ⑤ auth.usage —— 账号卡片上的额度窗口
//
// 上游：`POST {CAPI_URL}?action=DescribeUserBillingStatus&t=<seq>`
// 返回 `data.Response.usageStats[]`，优先取 `feature === "ai_credits"`，老账号回退
// `hunyuan_ai`；其余 feature（session_share / secret / storage）是会话共享、密钥、存储，
// 跟「AI 问答」不是一回事，混进去卡片上就会出现对不上的数字。
//
// ⚠⚠ `data` 里**不能有任何字段**：上游对 data 的键做严格校验，多一个键就回
//   `property xxx should not exist`（实测）。所以 body 只发 `{action, data:{}}`，
//   data 恒为空对象 —— 不要顺手把 feature / uin 之类塞进去。
//
// ⚠ 两条凭据链路的上游域名不同（INTEGRATION §1.3）：
//   · oauth（ot_session → JWT，推荐）：`https://orcaterm.com/cgi/api`，cookie 为 `ot_session=<token>`
//   · cookie（uin + skey，旧链路）：`https://api.orcaterm.cloud.tencent.com/cgi/api`，cookie 为 `uin=…; skey=…`
//   打错域名不会报鉴权错，只会「查不到额度」，看起来像接口没数据。
//
// 0.3.0 曾因 directRequest 的 unhandled 'error' 杀过宿主，所以一度改成静态文案。
// 0.5.2 恢复真实查询时加了三道保险：8s 超时、retry:false、任何异常都回退静态说明；
// 查询失败只影响卡片数字，不会让 provider 不可用。60s 缓存避免卡片刷新打爆上游。

import { CAPI_URL, OAUTH_BASE } from "../context.mjs"
import { credentialOf, csrfCode } from "../credential.mjs"
import { httpFetch } from "../net.mjs"
import { keepAliveTick, noteKeepAlive } from "./refresh.mjs"

export const BILLING_ACTION = "DescribeUserBillingStatus"

/** 当前积分制优先读 `ai_credits`；老账号回退到 `hunyuan_ai`。 */
const QUOTA_FEATURES = ["ai_credits", "hunyuan_ai"]

/** 额度窗口的展示名（SPEC §4 定死这个字符串） */
const QUOTA_NAME = "AI 问答"

const UPSTREAM_ORIGIN = "https://orcaterm.cloud.tencent.com"
const UPSTREAM_REFERER = `${UPSTREAM_ORIGIN}/terminal`
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
const TIMEOUT_MS = 15_000

// 凭据解析只在 src/credential.mjs 一份；re-export 保持旧调用点兼容。
export { credentialOf, csrfCode } from "../credential.mjs"

/** 额度接口 URL（链路不同 → 域名不同；`t` 是防缓存的序号） */
export function billingEndpoint(cred, now = Date.now()) {
  const base = cred?.kind === "oauth" ? `${OAUTH_BASE}/cgi/api` : CAPI_URL
  return `${base}?action=${encodeURIComponent(BILLING_ACTION)}&t=${now}`
}

/** 额度接口请求头：oauth 用 ot_session cookie，cookie 链路用 uin/skey + X-CsrfCode */
export function billingHeaders(cred, now = Date.now()) {
  const common = {
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": USER_AGENT,
    "x-seqid": `${now}-${Math.floor(Math.random() * 1e6)}`,
  }
  if (cred?.kind === "oauth") {
    // 产品接口读的是 cookie 里的 ot_session，Authorization 头它不认（INTEGRATION §1.3）
    return {
      ...common,
      origin: OAUTH_BASE,
      referer: `${OAUTH_BASE}/terminal`,
      "x-referer": `${OAUTH_BASE}/terminal`,
      cookie: "ot_session=" + cred.token,
    }
  }
  const parts = []
  if (cred?.uin) parts.push(`uin=${cred.uin}`)
  if (cred?.skey) parts.push(`skey=${cred.skey}`)
  if (cred?.p_skey) parts.push(`p_skey=${cred.p_skey}`)
  if (cred?.p_uin) parts.push(`p_uin=${cred.p_uin}`)
  return {
    ...common,
    origin: UPSTREAM_ORIGIN,
    referer: UPSTREAM_REFERER,
    "x-referer": UPSTREAM_REFERER,
    ...(cred?.skey ? { "x-csrfcode": csrfCode(cred.skey) } : {}),
    ...(parts.length ? { cookie: parts.join("; ") } : {}),
  }
}

/** 上游响应里的 `data.Response`（不同网关层级都见过两种包法） */
function billingResponse(payload) {
  return payload?.data?.Response ?? payload?.Response ?? payload
}

/** 上游是否明确拒绝了这个凭据（这条链路上等同于「需要重新登录」） */
function authRefused(text) {
  return /VERIFY_SKEY_UIN_FAILED|VERIFY_USER_FAILED|VERIFY_LOGIN_FAILED|NEED_UIN_AND_SKEY|NOT_LOGIN|UNAUTHORIZED|LOGIN_EXPIRED/i.test(
    String(text ?? ""),
  )
}

/**
 * 把 DescribeUserBillingStatus 的响应体解析成 magpie 的额度窗口数组。
 *
 * 只取 `feature === "hunyuan_ai"`：这是「AI 问答」次数，卡片上唯一有意义的数。
 * `limit` 不是有限数 → 不收（宁可空，也不显示编出来的上限）。
 *
 * @param {any} payload 已解析的 JSON
 * @returns {Array<{name: string, used: number, remaining: number, limit: number, unit: string}>}
 */
export function parseBilling(payload) {
  const resp = billingResponse(payload)
  const stats = Array.isArray(resp?.usageStats) ? resp.usageStats : []
  const hit =
    QUOTA_FEATURES.map((feature) => stats.find((s) => String(s?.feature ?? "").trim() === feature)).find(Boolean) || null
  if (!hit) return []

  const limit = Number(hit.quotaLimit)
  if (!Number.isFinite(limit) || limit < 0) return []
  const rawUsed = Number(hit.quotaUsed)
  const used = Number.isFinite(rawUsed) && rawUsed > 0 ? rawUsed : 0
  const resetAt = Date.parse(hit.quotaEndDate)

  return [
    {
      name: QUOTA_NAME,
      used,
      remaining: Math.max(0, limit - used),
      limit,
      unit: "积分",
      ...(Number.isFinite(resetAt) ? { resetsAt: new Date(resetAt).toISOString() } : {}),
    },
  ]
}

/** 钩子的入参可能是 creds 本身，也可能是 `getAuth()`（两种调用方式都见过） */
async function resolveAuth(input) {
  if (typeof input === "function") {
    try {
      return await input()
    } catch {
      return null
    }
  }
  if (input && typeof input === "object") return input.auth ?? input.creds ?? input
  return null
}

function parseJson(text) {
  const t = String(text ?? "").trim()
  if (!t) return null
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

/** 卡片上显示的文字（窗口的 display） */
export const QUOTA_DISPLAY = "积分：免费版 1,000/月 · 专业版 3,000/月；不结转；模型名后已标倍率"

/**
 * 额度窗口：静态积分说明。
 *
 * 不发网络、不读凭据 —— 未登录也返回同一个窗口（它是产品事实，不是账号状态）。
 * 唯一的硬约束是限流（10 次/分钟/账号），写进 display 让用户知道边界在哪。
 *
 * ⚠ 返回形状是 **{ windows: [...] }**，不是裸数组：magpie 只认包了 windows 键的
 *   对象（chatbox-bulk 的 unknownUsage() 同款；裸数组会被当成「没配额度」→「未知」）。
 *   aside: true = 纯文字窗格，不参与限流路由。
 */
function fallbackUsage() {
  return {
    windows: [
      {
        name: QUOTA_NAME,
        display: QUOTA_DISPLAY,
        aside: true,
      },
    ],
  }
}

function displayOf(window) {
  const reset = window.resetsAt ? ` · ${new Date(window.resetsAt).toLocaleDateString("zh-CN")} 刷新` : ""
  return `${window.name}：已用 ${window.used} / ${window.limit} ${window.unit}（剩余 ${window.remaining}）${reset}`
}

const USAGE_CACHE = new Map()

/** 成功聊天后主动失效，避免卡片在 60s 内继续显示旧积分。 */
export function invalidateUsage(accountKey) {
  if (accountKey) USAGE_CACHE.delete(accountKey)
  else USAGE_CACHE.clear()
}

export function usageHook() {
  return async (input) => {
    try {
      const auth = await resolveAuth(input)
      // 宿主每隔几分钟就问一次额度 —— 这是插件唯一稳定拿到的「心跳」。
      // 顺手把凭据续住（0.8.3）：凭据临期时这里会真的去续，其余时候光速返回。
      noteKeepAlive(auth)
      void keepAliveTick(auth).catch(() => {})
      const cred = credentialOf(auth)
      if (!cred) return fallbackUsage()
      const cached = USAGE_CACHE.get(cred.key)
      if (cached && Date.now() - cached.at < 60_000) return cached.value
      const res = await httpFetch(billingEndpoint(cred), {
        method: "POST",
        headers: billingHeaders(cred),
        body: JSON.stringify({ action: BILLING_ACTION, data: {} }),
        timeoutMs: 8_000,
        retry: false,
      })
      if (!res?.ok || typeof res.text !== "function") return fallbackUsage()
      const payload = parseJson(await res.text())
      const parsed = parseBilling(payload)
      if (!parsed.length) return fallbackUsage()
      const value = {
        windows: parsed.map((window) => ({
          ...window,
          name: QUOTA_NAME,
          display: displayOf(window),
          aside: false,
        })),
      }
      USAGE_CACHE.set(cred.key, { at: Date.now(), value })
      return value
    } catch {
      return fallbackUsage()
    }
  }
}
