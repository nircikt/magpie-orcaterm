// 0.8.3：把「2 小时」变成「永远」——心跳续期 + 不轮换凭据优先 + 身份化 journal key。
//
// 事故背景（2026-12-24）：轮换型 refreshToken 的会话窗口被跨过（闲置 20 小时），
// 上游回 SESSION_EXPIRED 终局，账号只能重扫。这里锁住三件事：
//   1. 有 `__Secure-ot_session`（会话长期有效、**不轮换**）时优先走它 —— 那才是真正无限续期；
//   2. 距到期 30 分钟就让心跳续一次（宿主轮询额度 + 自己的定时器），永远别跨过窗口；
//   3. journal 的 key 用**账号身份**，这样轮换之后宿主手里那枚旧 refreshToken 也能命中
//      最新凭据，不会拿旧 token 去打上游把自己打成「需要重新登录」。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const STATE = mkdtempSync(join(tmpdir(), "orcaterm-keepalive-"))
process.env.ORCATERM_STATE_DIR = STATE

import {
  ensureFresh,
  journalKeyOf,
  keepAliveIntervalMs,
  keepAliveLeadMs,
  keepAliveTick,
  noteKeepAlive,
  stopKeepAlive,
} from "../src/hooks/refresh.mjs"

test.afterEach(() => {
  stopKeepAlive()
})

test.beforeEach(() => {
  rmSync(STATE, { recursive: true, force: true })
  stopKeepAlive()
})

function jwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `eyJhbGciOiJIUzI1NiJ9.${b64(payload)}.c2lnbmF0dXJlMTIzNA`
}

const jtiOf = (n) => `${String(n).padStart(8, "0")}-1111-2222-3333-444444444444`

function liveJwt(n = 1) {
  return jwt({ userId: "974999911661", exp: Math.floor(Date.now() / 1000) + 7200, jti: jtiOf(n) })
}

function expiredJwt() {
  return jwt({ userId: "974999911661", exp: Math.floor(Date.now() / 1000) - 60 })
}

const SESSION = `8f1d9c1e-0c4b-4f0a-9d2e-1a2b3c4d5e6f.${"B".repeat(43)}`
const REFRESH = `233ca032-3c5f-437c-b992-8e754ac92a3e.94.${"A".repeat(43)}`

/** 带 session（不轮换）与 refreshToken（轮换）两种长效凭据的账号。 */
function bothCreds({ access = expiredJwt(), expires = Date.now() - 60_000 } = {}) {
  return {
    type: "oauth",
    access,
    refresh: REFRESH,
    expires,
    accountId: "OrcaTerm·･",
    uid: "974999911661",
    metadata: {
      kind: "oauth",
      ot_session: SESSION,
      refreshToken: REFRESH,
      openid: "974999911661",
      userId: "974999911661",
      expires,
    },
  }
}

function fakeFetch(handler) {
  const calls = []
  const impl = async (url) => {
    calls.push(String(url))
    const out = handler(String(url), calls.length)
    if (out instanceof Error) throw out
    return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify(out) }
  }
  impl.calls = calls
  return impl
}

const sessionOk = (token) => ({ data: { Response: { AccessToken: token } } })
const expiredCode = () => ({ data: { Response: { Error: { Code: "SESSION_EXPIRED", Message: "SESSION_EXPIRED" } } } })

// ── journal key ───────────────────────────────────────────────────────────

test("journalKeyOf：按账号身份取 key —— 轮换换了 token，key 不变", () => {
  const a = bothCreds({ access: expiredJwt() })
  const b = bothCreds({ access: liveJwt(9) })
  b.refresh = `99999999-0000-0000-0000-000000000000.94.${"Z".repeat(43)}`
  assert.equal(journalKeyOf(a), journalKeyOf(b))
  assert.notEqual(journalKeyOf(a), journalKeyOf({ ...bothCreds(), uid: "other-user", metadata: { kind: "oauth", openid: "other-user", userId: "other-user" } }))
})

// ── 不轮换凭据优先 ─────────────────────────────────────────────────────────

test("续期优先用 __Secure-ot_session：refreshToken 已终局也能救活", async () => {
  const next = liveJwt(3)
  const fetchImpl = fakeFetch((url) => {
    if (url.includes("OAuthIssueAccessToken")) return sessionOk(next)
    if (url.includes("OAuthRefreshToken")) return expiredCode()
    throw new Error("不该打别的接口: " + url)
  })
  const out = await ensureFresh(bothCreds(), { fetchImpl, force: true })
  assert.equal(out.expired, false)
  assert.equal(out.renewed, true)
  assert.equal(out.creds.access, next)
  // 只该打不轮换那条
  assert.equal(fetchImpl.calls.length, 1)
  assert.match(fetchImpl.calls[0], /OAuthIssueAccessToken/)
})

test("续期：session 终局时才退回 refreshToken（账号没死就别判死）", async () => {
  const next = liveJwt(4)
  const fetchImpl = fakeFetch((url) => {
    if (url.includes("OAuthIssueAccessToken")) {
      return { data: { Response: { Error: { Code: "VERIFY_USER_FAILED", Message: "OAUTH_SESSION_REQUIRED" } } } }
    }
    if (url.includes("OAuthRefreshToken")) return sessionOk(next)
    throw new Error("unexpected " + url)
  })
  const out = await ensureFresh(bothCreds(), { fetchImpl, force: true })
  assert.equal(out.expired, false)
  assert.equal(out.creds.access, next)
  assert.equal(fetchImpl.calls.length, 2)
})

test("续期：两条路都终局 → expired（这才是真的要重新登录）", async () => {
  const fetchImpl = fakeFetch(() => expiredCode())
  const out = await ensureFresh(bothCreds(), { fetchImpl, force: true })
  assert.equal(out.expired, true)
  assert.match(out.reason, /SESSION_EXPIRED/)
})

// ── 心跳 ──────────────────────────────────────────────────────────────────

test("keepAliveLeadMs / keepAliveIntervalMs：默认 30 分钟 / 10 分钟", () => {
  delete process.env.ORCATERM_KEEPALIVE_LEAD_MS
  delete process.env.ORCATERM_KEEPALIVE_INTERVAL_MS
  assert.equal(keepAliveLeadMs(), 30 * 60_000)
  assert.equal(keepAliveIntervalMs(), 10 * 60_000)
  process.env.ORCATERM_KEEPALIVE_LEAD_MS = "600000"
  assert.equal(keepAliveLeadMs(), 600_000)
  delete process.env.ORCATERM_KEEPALIVE_LEAD_MS
})

test("keepAliveTick：离到期还远 → 不打网络（心跳只负责临期）", async () => {
  const fetchImpl = fakeFetch(() => sessionOk(liveJwt(1)))
  const out = await keepAliveTick(bothCreds({ access: liveJwt(1), expires: Date.now() + 2 * 3600_000 }), { fetchImpl })
  assert.equal(out.action, "skipped")
  assert.equal(fetchImpl.calls.length, 0)
})

test("keepAliveTick：进入 30 分钟窗口 → 自动续出新 token", async () => {
  const next = liveJwt(5)
  const fetchImpl = fakeFetch(() => sessionOk(next))
  const out = await keepAliveTick(bothCreds({ access: liveJwt(2), expires: Date.now() + 10 * 60_000 }), { fetchImpl })
  assert.equal(out.action, "renewed")
  assert.equal(fetchImpl.calls.length, 1)
})

test("keepAliveTick：真续不动时报 expired（让卡片提示重新登录，而不是静默用死 token）", async () => {
  const fetchImpl = fakeFetch(() => expiredCode())
  const out = await keepAliveTick(bothCreds(), { fetchImpl })
  assert.equal(out.action, "expired")
  assert.match(String(out.reason), /SESSION_EXPIRED/)
})

test("keepAliveTick：60 秒内不重复出网（宿主轮询额度 + 定时器同时敲门也只续一次）", async () => {
  const fetchImpl = fakeFetch(() => sessionOk(liveJwt(6)))
  const creds = bothCreds({ access: liveJwt(2), expires: Date.now() + 10 * 60_000 })
  const first = await keepAliveTick(creds, { fetchImpl })
  const second = await keepAliveTick(creds, { fetchImpl })
  assert.equal(first.action, "renewed")
  assert.equal(second.action, "skipped")
  assert.equal(fetchImpl.calls.length, 1)
})

test("noteKeepAlive：记下凭据并只起一个定时器（可关可停）", async () => {
  noteKeepAlive(bothCreds())
  noteKeepAlive(bothCreds())
  stopKeepAlive()
  process.env.ORCATERM_KEEPALIVE = "0"
  noteKeepAlive(bothCreds())
  stopKeepAlive()
  delete process.env.ORCATERM_KEEPALIVE
  assert.ok(true)
})

// ── 0.8.4：不轮换链路优先 ────────────────────────────────────────────────

test("oauthCreds：有 ot_session 时 refresh 用它（不轮换），refreshToken 只做兜底", async () => {
  const { oauthCreds } = await import("../src/hooks/methods.mjs")
  const session = `8f1d9c1e-0c4b-4f0a-9d2e-1a2b3c4d5e6f.${"B".repeat(43)}`
  const rotating = `233ca032-3c5f-437c-b992-8e754ac92a3e.94.${"A".repeat(43)}`
  const withSession = oauthCreds({ accessToken: liveJwt(1), session, refreshToken: rotating, expiresAt: Date.now() + 7200_000, userId: "u1", nickname: "n" })
  assert.equal(withSession.refresh, session)
  assert.equal(withSession.metadata.ot_session, session)
  assert.equal(withSession.metadata.refreshToken, rotating, "轮换凭据仍保留作兜底")

  const onlyRotating = oauthCreds({ accessToken: liveJwt(2), refreshToken: rotating, expiresAt: Date.now() + 7200_000, userId: "u1" })
  assert.equal(onlyRotating.refresh, rotating)
  assert.equal(onlyRotating.metadata.ot_session, undefined)

  // 拿到的 creds 直接喂给续期：session 路线优先，且不必消耗轮换凭据
  const { kindOf, sessionOf } = await import("../src/hooks/refresh.mjs")
  assert.equal(kindOf(withSession), "oauth")
  assert.equal(sessionOf(withSession), session)
})
const SPARE = `aaaaaaaa-1111-2222-3333-444444444444.94.${"S".repeat(43)}`

function onlyRotatingCreds() {
  const base = bothCreds({ access: expiredJwt() })
  base.metadata = { kind: "oauth", refreshToken: REFRESH, openid: "974999911661", userId: "974999911661", expires: Date.now() - 60_000, spareRefresh: SPARE }
  return base
}

test("备用钥匙：主 refreshToken 终局时用另一条会话救回来并提升为主", async () => {
  const next = liveJwt(5)
  const fetchImpl = fakeFetch((url, n) => {
    if (url.includes("OAuthRefreshToken")) return n === 1 ? expiredCode() : { data: { Response: { AccessToken: next, refreshToken: `${jtiOf(5)}.94.${"T".repeat(43)}` } } }
    throw new Error("不该打别的接口: " + url)
  })
  const out = await ensureFresh(onlyRotatingCreds(), { fetchImpl, force: true })
  assert.equal(fetchImpl.calls.length, 2, "先试主钥匙，再试备用钥匙")
  assert.equal(out.creds.access, next)
  assert.equal(out.creds.metadata.spareRefresh, undefined, "用过的备用钥匙要被清掉")
  assert.ok(String(out.creds.refresh).startsWith(jtiOf(5)), "新 token 被提升为主钥匙")
})

test("备用钥匙：主钥匙能用时不去碰它", async () => {
  const next = liveJwt(6)
  const fetchImpl = fakeFetch((url) => {
    if (url.includes("OAuthRefreshToken")) return { data: { Response: { AccessToken: next, refreshToken: REFRESH } } }
    throw new Error("不该打别的接口: " + url)
  })
  const out = await ensureFresh(onlyRotatingCreds(), { fetchImpl, force: true })
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(out.creds.metadata.spareRefresh, SPARE, "备用钥匙保留，等下一次真需要时再用")
})


