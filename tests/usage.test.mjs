// tests/usage.test.mjs —— 额度钩子（纯单元，不联网）
//
// 守三条：
//   1. 有凭据时查真实积分；失败/未登录回退静态说明（8s 超时，不抛到宿主）
//   2. 未登录也返回同一个窗口 —— 它是产品事实，不是账号状态
//   3. parseBilling / billingHeaders / csrfCode 作为纯函数仍然正确

import { afterEach, test } from "node:test"
import { __setHttpFetchForTest } from "../src/net.mjs"
import assert from "node:assert/strict"

import { billingEndpoint, billingHeaders, csrfCode, parseBilling, usageHook, QUOTA_DISPLAY } from "../src/hooks/usage.mjs"
import { CAPI_URL, OAUTH_BASE } from "../src/context.mjs"

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  __setHttpFetchForTest(null)
})

/** 造一份 BillingStatus 响应 */
function billingResponse(stats, extra = {}) {
  return { data: { Response: { usageStats: stats, ...extra } } }
}

/** 把两层网络都拦住：httpFetch 注入点 + globalThis.fetch，任何一条被调用都算失败 */
function guardNetwork() {
  const hits = { httpFetch: 0, fetch: 0 }
  __setHttpFetchForTest(async () => {
    hits.httpFetch += 1
    return new Response("{}", { status: 200 })
  })
  globalThis.fetch = async () => {
    hits.fetch += 1
    return new Response("{}", { status: 200 })
  }
  return hits
}

const COOKIE_CREDS = {
  type: "success",
  access: "uin=o1234567890; skey=AbCdEf123456",
  refresh: "uin=o1234567890; skey=AbCdEf123456",
  expires: 0,
  accountId: "控制台号",
  uid: "o1234567890",
  metadata: { kind: "cookie", uin: "o1234567890", skey: "AbCdEf123456" },
}

const OAUTH_CREDS = {
  type: "success",
  access: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  refresh: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  expires: 0,
  accountId: "扫码号",
  uid: "openid-1",
  metadata: { kind: "oauth", openid: "openid-1" },
}

// ── 钩子契约 ───────────────────────────────────────────────────────────────

test("usageHook：返回 { windows: [...] } 的 text 窗口，display 是积分说明且不编数字", async () => {
  const report = await usageHook()(null)
  assert.deepEqual(Object.keys(report), ["windows"], "必须是 { windows: [...] } 形状（裸数组会被当成没配额度）")
  const windows = report.windows
  assert.equal(windows.length, 1)
  const w = windows[0]
  assert.equal(w.display, QUOTA_DISPLAY)
  assert.match(w.display, /积分/)
  assert.equal(w.name, "AI 问答")
  // aside: true = 纯文字窗格；没有 limit / unit —— 有就会渲染成「x / y」的数字进度条
  assert.equal(w.aside, true)
  assert.equal(w.limit, undefined)
  assert.equal(w.unit, undefined)
})

test("usageHook：未登录 / 空参 / 非对象 → 同一个窗口（产品事实，不依赖账号）", async () => {
  const expected = (await usageHook()(null)).windows
  assert.deepEqual((await usageHook()(null)).windows, expected)
  assert.deepEqual((await usageHook()(undefined)).windows, expected)
  assert.deepEqual((await usageHook()({ type: "success" })).windows, expected)
  assert.deepEqual((await usageHook()("nope")).windows, expected)
})

test("usageHook：登录后读取真实积分窗口；失败回退静态说明", async () => {
  const calls = []
  __setHttpFetchForTest(async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(
      JSON.stringify({
        data: { Response: { usageStats: [{ feature: "ai_credits", quotaLimit: 1000, quotaUsed: 20 }] } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })
  try {
    const creds = { access: "eyJhbGciOiJIUzI1NiJ9.payload.sig", metadata: { kind: "oauth" } }
    const out = await usageHook()(creds)
    assert.equal(calls.length, 1)
    assert.equal(out.windows[0].used, 20)
    assert.equal(out.windows[0].remaining, 980)
    assert.equal(out.windows[0].aside, false)
    assert.match(out.windows[0].display, /剩余 980/)

    __setHttpFetchForTest(async () => {
      throw new Error("billing down")
    })
    const fallback = await usageHook()({ access: "another", metadata: { kind: "oauth" } })
    assert.equal(fallback.windows[0].display, QUOTA_DISPLAY)
  } finally {
    __setHttpFetchForTest(null)
  }
})

test("usageHook：cookie 链路打 CAPI_URL 并带 uin/skey", async () => {
  const calls = []
  __setHttpFetchForTest(async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(
      JSON.stringify({ data: { Response: { usageStats: [{ feature: "ai_credits", quotaLimit: 1000, quotaUsed: 5 }] } } }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  })
  try {
    const creds = { access: ["uin=o1", "skey=s1"].join("; "), metadata: { kind: "cookie", uin: "o1", skey: "s1" } }
    const out = await usageHook()(creds)
    assert.equal(calls.length, 1)
    assert.ok(calls[0].url.startsWith(CAPI_URL))
    assert.match(String(calls[0].init.headers.cookie), /uin=o1/)
    assert.match(String(calls[0].init.headers.cookie), /skey=s1/)
    assert.equal(out.windows[0].used, 5)
  } finally {
    __setHttpFetchForTest(null)
  }
})

test("usageHook：入参是 getAuth() 函数会解析一次；没有凭据回退说明", async () => {
  let called = 0
  const windows = await usageHook()(async () => {
    called += 1
    return null
  })
  assert.equal(called, 1)
  assert.equal(windows.windows[0].display, QUOTA_DISPLAY)
})

test("usageHook：getAuth() 抛错也不影响（凭据来源与钩子解耦）", async () => {
  const report = await usageHook()(async () => {
    throw new Error("not signed in")
  })
  assert.equal(report.windows[0].display, QUOTA_DISPLAY)
})

// ── 上游契约的纯函数（描述 DescribeUserBillingStatus 的形状，恢复真实查询时的积木）──────

test("parseBilling：取 ai_credits / hunyuan_ai，单位「积分」", () => {
  const [w] = parseBilling(
    billingResponse([
      { feature: "session_share", quotaLimit: "999", quotaUsed: "1" },
      { feature: "hunyuan_ai", quotaLimit: "100", quotaUsed: "20" },
    ]),
  )
  assert.deepEqual(w, { name: "AI 问答", used: 20, remaining: 80, limit: 100, unit: "积分" })
})

test("parseBilling：quotaLimit 不是有限数 → 不收（宁可空也不编上限）", () => {
  assert.deepEqual(parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaLimit: "abc", quotaUsed: 1 }])), [])
  assert.deepEqual(parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaUsed: 1 }])), [])
  assert.deepEqual(parseBilling(null), [])
  assert.deepEqual(parseBilling({}), [])
})

test("parseBilling：没有 hunyuan_ai 这条 → 空数组（不拿别的 feature 充数）", () => {
  assert.deepEqual(parseBilling(billingResponse([{ feature: "session_share", quotaLimit: 10, quotaUsed: 3 }])), [])
})

test("parseBilling：用超了 remaining 也不为负", () => {
  const [window] = parseBilling(billingResponse([{ feature: "hunyuan_ai", quotaLimit: 10, quotaUsed: 13 }]))
  assert.equal(window.used, 13)
  assert.equal(window.remaining, 0)
  assert.equal(window.unit, "积分")
})

test("parseBilling：quotaEndDate → resetsAt ISO", () => {
  const [w] = parseBilling(
    billingResponse([
      { feature: "ai_credits", quotaLimit: 1000, quotaUsed: 1, quotaEndDate: "2027-01-01T00:00:00.000Z" },
    ]),
  )
  assert.equal(w.resetsAt, "2027-01-01T00:00:00.000Z")
})

test("billingEndpoint/billingHeaders：链路决定域名与凭据位置", () => {
  const cookie = { kind: "cookie", token: "", uin: "o1", skey: "s1", p_uin: "", p_skey: "" }
  const oauth = { kind: "oauth", token: "tok", uin: "", skey: "", p_uin: "", p_skey: "" }

  assert.ok(billingEndpoint(cookie, 1).startsWith(CAPI_URL))
  assert.ok(billingEndpoint(cookie, 1).endsWith("&t=1"))
  assert.ok(billingEndpoint(oauth, 1).startsWith(`${OAUTH_BASE}/cgi/api`))
  assert.equal(billingHeaders(cookie, 1).cookie, "uin=o1; skey=s1")
  assert.equal(billingHeaders(oauth, 1).cookie, "ot_session=tok")
  assert.equal(billingHeaders(oauth, 1)["x-csrfcode"], undefined) // JWT 链路不需要 csrf
})

test("csrfCode：djb2 低 31 位（十进制字符串）", () => {
  assert.equal(csrfCode(""), "")
  assert.match(csrfCode("AbCdEf123456"), /^\d+$/)
  assert.equal(csrfCode("abc"), csrfCode("abc"))
})
