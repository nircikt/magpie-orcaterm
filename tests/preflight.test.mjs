// 0.8.2：请求路径上的凭据自愈（ensureFresh）+ 传输层抖动重试。
//
// 事故背景（2026-12-24 实测）：access JWT 2026-12-22T22:55:58Z 到期；宿主唯一一次
// refresh 在 2026-12-23T19:40:15Z 被网络 abort（`This operation was aborted`）→ 插件按
// 非终局返回 kept → 此后没人再调 refresh → 上游回收整条 OAuth 会话（SESSION_EXPIRED 终局），
// 账号只能重扫。这里锁住两条防线：
//   1. 传输层失败原地重试（一次抖动不等于掉线）；
//   2. loader 每次出网前，只要 JWT 临期/过期就再续一次；真续不动就明确报「重新登录」。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const STATE = mkdtempSync(join(tmpdir(), "orcaterm-preflight-"))
process.env.ORCATERM_STATE_DIR = STATE
delete process.env.ORCATERM_PREFLIGHT

import {
  PREFLIGHT_LEAD_MS,
  ensureFresh,
  isTransientAuthError,
  withTransientRetry,
} from "../src/hooks/refresh.mjs"
import { LoginError } from "../src/login/wechat.mjs"

test.beforeEach(() => {
  rmSync(STATE, { recursive: true, force: true })
})

function jwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `eyJhbGciOiJIUzI1NiJ9.${b64(payload)}.c2lnbmF0dXJlMTIzNA`
}

function liveJwt(seconds = 7200, jti = "233ca032-3c5f-437c-b992-8e754ac92a3e") {
  return jwt({ userId: "974999911661", providerUsername: "･", exp: Math.floor(Date.now() / 1000) + seconds, jti })
}

function deadJwt() {
  return jwt({ userId: "974999911661", providerUsername: "･", exp: Math.floor(Date.now() / 1000) - 60 })
}

function oauthCreds({ access, expires, refreshToken = "233ca032-3c5f-437c-b992-8e754ac92a3e.94.abc" } = {}) {
  return {
    type: "oauth",
    access: access ?? deadJwt(),
    refresh: refreshToken,
    expires: expires ?? Date.now() - 60_000,
    accountId: "OrcaTerm·･",
    uid: "974999911661",
    metadata: {
      kind: "oauth",
      refreshToken,
      openid: "974999911661",
      userId: "974999911661",
      nickname: "･",
      expires: expires ?? Date.now() - 60_000,
    },
  }
}

/** 按 url 回固定 JSON 的假 fetch；可注入抛错。 */
function fakeFetch(handler) {
  const calls = []
  const impl = async (url) => {
    calls.push(String(url))
    const out = handler(String(url), calls.length)
    if (out instanceof Error) throw out
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify(out),
    }
  }
  impl.calls = calls
  return impl
}

// ── isTransientAuthError / withTransientRetry ──────────────────────────────

test("isTransientAuthError：网络抖动算，上游终局码不算", () => {
  assert.equal(isTransientAuthError(new LoginError("NETWORK", "续期请求发不出去：This operation was aborted")), true)
  assert.equal(isTransientAuthError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), true)
  assert.equal(isTransientAuthError(Object.assign(new Error("aborted"), { name: "AbortError" })), true)
  assert.equal(isTransientAuthError(new LoginError("EXPIRED", "SESSION_EXPIRED | SESSION_EXPIRED")), false)
  assert.equal(isTransientAuthError(new LoginError("NO_TOKEN", "响应里没有 AccessToken")), false)
})

test("withTransientRetry：一次 abort 后重试成功（这正是 2026-12-24 事故没做到的事）", async () => {
  let n = 0
  const out = await withTransientRetry(
    async () => {
      n += 1
      if (n === 1) throw new LoginError("NETWORK", "续期请求发不出去：This operation was aborted")
      return "ok"
    },
    { delays: [1, 1] },
  )
  assert.equal(out, "ok")
  assert.equal(n, 2)
})

test("withTransientRetry：终局码不重试（不撞上游节奏风控）", async () => {
  let n = 0
  await assert.rejects(
    withTransientRetry(
      async () => {
        n += 1
        throw new LoginError("EXPIRED", "SESSION_EXPIRED")
      },
      { delays: [1, 1] },
    ),
    /SESSION_EXPIRED/,
  )
  assert.equal(n, 1)
})

// ── ensureFresh ────────────────────────────────────────────────────────────

test("ensureFresh：token 还新鲜 → 不动网络", async () => {
  const fetchImpl = fakeFetch(() => ({ data: { Response: { AccessToken: liveJwt() } } }))
  const creds = oauthCreds({ access: liveJwt(7200), expires: Date.now() + 7200_000 })
  const out = await ensureFresh(creds, { fetchImpl })
  assert.equal(out.renewed, false)
  assert.equal(out.expired, false)
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(out.creds.access, creds.access)
})

test("ensureFresh：临期（< lead）→ 续出新 token（renewed）", async () => {
  const next = liveJwt(7200, "aaaaaaaa-1111-2222-3333-444444444444")
  const fetchImpl = fakeFetch(() => ({ data: { Response: { AccessToken: next } } }))
  const creds = oauthCreds({ access: liveJwt(60), expires: Date.now() + 60_000 })
  assert.ok(PREFLIGHT_LEAD_MS > 60_000)

  const out = await ensureFresh(creds, { fetchImpl })
  assert.equal(out.expired, false)
  assert.equal(out.renewed, true)
  assert.equal(out.creds.access, next)
  assert.ok(out.creds.expires > Date.now() + 60 * 60_000)
  assert.equal(fetchImpl.calls.length, 1)
})

test("ensureFresh：已过期 + 上游 SESSION_EXPIRED → expired=true 且带原因", async () => {
  const fetchImpl = fakeFetch(() => ({
    data: { Response: { Error: { Code: "SESSION_EXPIRED", Message: "SESSION_EXPIRED" } } },
  }))
  const out = await ensureFresh(oauthCreds(), { fetchImpl })
  assert.equal(out.expired, true)
  assert.match(out.reason, /SESSION_EXPIRED/)
})

test("ensureFresh：一次 abort 之后重试成功 → 不会误判成过期", async () => {
  const next = liveJwt(7200, "bbbbbbbb-1111-2222-3333-444444444444")
  let n = 0
  const fetchImpl = fakeFetch(() => {
    n += 1
    if (n === 1) return new LoginError("NETWORK", "续期请求发不出去：This operation was aborted")
    return { data: { Response: { AccessToken: next } } }
  })
  const out = await ensureFresh(oauthCreds(), { fetchImpl })
  assert.equal(out.expired, false)
  assert.equal(out.renewed, true)
  assert.equal(out.creds.access, next)
})

test("ensureFresh：网络一直不通且 token 已过期 → expired=true（提示重新登录），不抛错", async () => {
  const fetchImpl = fakeFetch(() => new LoginError("NETWORK", "续期请求发不出去：This operation was aborted"))
  const out = await ensureFresh(oauthCreds(), { fetchImpl })
  assert.equal(out.expired, true)
  assert.match(out.reason, /aborted/i)
})

test("ensureFresh：网络不通但本地 token 还没过期 → 放行（不提前打死好请求）", async () => {
  const fetchImpl = fakeFetch(() => new LoginError("NETWORK", "ECONNRESET"))
  const creds = oauthCreds({ access: liveJwt(120), expires: Date.now() + 120_000 })
  const out = await ensureFresh(creds, { fetchImpl })
  assert.equal(out.expired, false)
  assert.equal(out.creds.access, creds.access)
})

test("ensureFresh：cookie 链路完全不动（上游没有续期接口）", async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error("不该发请求")
  })
  const out = await ensureFresh({ access: "uin=o777; skey=deadbeef", expires: 0 }, { fetchImpl })
  assert.equal(out.renewed, false)
  assert.equal(out.expired, false)
  assert.equal(fetchImpl.calls.length, 0)
})

test("ensureFresh：expires 未知（0）→ 不猜、不打网络", async () => {
  const fetchImpl = fakeFetch(() => ({ data: { Response: { AccessToken: liveJwt() } } }))
  // 没有 expires、access 又不是 JWT（拿不到 exp）→ 判不出临期，就别猜也别出网
  const opaque = oauthCreds({ expires: 0, refreshToken: "" })
  opaque.access = `233ca032-3c5f-437c-b992-8e754ac92a3e.${"C".repeat(43)}`
  delete opaque.metadata.refreshToken
  const out = await ensureFresh(opaque, { fetchImpl })
  assert.equal(out.renewed, false)
  assert.equal(fetchImpl.calls.length, 0)
})

test("ensureFresh：journal 短路——同一凭据第二次不再打网络", async () => {
  const next = liveJwt(7200, "cccccccc-1111-2222-3333-444444444444")
  const fetchImpl = fakeFetch(() => ({ data: { Response: { AccessToken: next } } }))
  const first = await ensureFresh(oauthCreds(), { fetchImpl })
  assert.equal(first.renewed, true)
  assert.equal(fetchImpl.calls.length, 1)

  const second = await ensureFresh(oauthCreds(), { fetchImpl })
  assert.equal(second.expired, false)
  assert.equal(fetchImpl.calls.length, 1, "journal 里有刚续好的凭据，第二次不该再出网")
})
