// ③ auth.refresh —— 续期
//
// ═══ 两条链路，续期方式完全不同 ═══════════════════════════════════════
//   `kind: "oauth"`（默认）：
//     宿主手里的 `access` 是 2 小时的 JWT，`metadata.ot_session`（或 `refresh`）是长期
//     `__Secure-ot_session`。续期 = **再调一次** `OAuthIssueAccessToken`，不用重新扫码。
//     第二代（没有 ot_session、只有 JWT 的那种，见 methods.mjs 的无浏览器兜底）
//     走 `OAuthRefreshToken`。
//
//   `kind: "cookie"`：控制台 `uin`+`skey`。
//     上游没有续期接口（会话一直有效，直到用户登出控制台）。所以**原样返回**，
//     不编造过期时间、不假装续期成功。
//
// ═══ 合并语义（铁律 3） ═══════════════════════════════════════════════
//   宿主拿这个返回值去覆盖账号记录。只返回新字段会把 `metadata.openid/uin/skey`
//   这些 loader 随时要用的东西**抹掉**。所以这里永远返回「旧对象 + 新字段」的合并结果，
//   且空串/undefined 视为「这次没给新值」而不是「清空」。
//
// ═══ 什么时候算「真失效」 ═════════════════════════════════════════════
//   判据只有三个：`NEED_UIN_AND_SKEY`、`VERIFY_*`、`code 10050000`。
//   只有这三种才给错误挂 `signIn: "expired"`；其余（网络、上游 5xx、参数问题）
//   一律原样返回 —— 把一个好账号标成「需要重新登录」比不续期更糟。

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { FATAL_AUTH_RE, LoginError, OAUTH_BASE, issueAccessToken, looksLikeAccessToken, looksLikeRefreshToken, readTokenClaims, refreshOAuthToken } from "../login/wechat.mjs"

/**
 * 「还新鲜就先不动网络」的阈值 —— 必须**明显大于**宿主的 `refreshLead`。
 *
 * ⚠ 这个数字和 auth.mjs 的 `refreshLead`（默认 30 分钟）耦合：
 *   宿主是「距到期 30 分钟时调一次 refresh」。这里取 40 分钟 > lead；
 *   对剩余 40 分钟以上的顺手调用仍可短路，按 lead 触发的真实续期放行。
 *   改 lead 时这里要同步放大（断言见 tests/refresh.test.mjs）。
 */
export const REFRESH_LEAD_GUARD_MS = 40 * 60 * 1000

/** 登录真失效的判据（与 wechat.mjs FATAL_AUTH_RE 同源，别再各写一份）。 */
const FATAL_RE = FATAL_AUTH_RE

/**
 * 凭据属于哪条链路。
 *
 * 显式 `metadata.kind` 优先（methods.mjs 登录时就写好了）；
 * 老账号没有这个字段，只能按形状反推：有 ot_session → oauth，有 uin+skey → cookie。
 *
 * @param {any} creds
 * @returns {"oauth" | "cookie" | "unknown"}
 */
export function kindOf(creds) {
  const declared = String(creds?.metadata?.kind ?? "").trim()
  if (declared === "oauth" || declared === "cookie") return declared
  if (sessionOf(creds)) return "oauth"
  if (creds?.metadata?.uin && creds?.metadata?.skey) return "cookie"
  if (looksLikeAccessToken(tokenOf(creds))) return "oauth"
  return "unknown"
}

/**
 * 取长期凭据 `__Secure-ot_session`。
 *
 * 三个可能的位置都要看：`metadata.ot_session` 是标准位；`refresh` 是登录时留给宿主的
 * 续期字段（methods.mjs 把 session 放在这里）；`access` 在「只拿到 session、还没换 JWT」
 * 的中间态里也可能就是它。
 *
 * @param {any} creds
 * @returns {string}
 */
export function sessionOf(creds) {
  const candidates = [creds?.metadata?.ot_session, creds?.refresh, creds?.access, creds?.key]
  for (const c of candidates) {
    const s = String(c ?? "").trim()
    // 只认「像 ot_session 的值」：`<uuid>.<43 字符>` 或至少不含空白的长串；
    // 不能把控制台 cookie 串（`uin=…; skey=…`）误当成 session
    if (!s || s.includes("=") || /\s/.test(s)) continue
    // ⚠ 也不能把官方长效 refreshToken 当成 ot_session：它同样形如 `<uuid>.<数字>.<43 字符>`，
    //   拿去打 OAuthIssueAccessToken 只会得到 VERIFY_USER_FAILED。两者形状必须分开判。
    if (looksLikeRefreshToken(s)) continue
    if (/^[A-Za-z0-9_\-.]{16,4096}$/.test(s) && !looksLikeAccessToken(s)) return s
  }
  return ""
}

/**
 * 取官方长效 refreshToken（桌面客户端那枚，`<jti>.<n>.<43 字符>`）。
 *
 * 位置：`refresh`（登录时 methods.mjs 就写这儿）或 `metadata.refreshToken`。
 * 只认形状，不在这里校验 jti 归属（归属在 wechat 的 refreshTokenFor 里做）。
 *
 * @param {any} creds
 * @returns {string}
 */
export function refreshTokenOf(creds) {
  const candidates = [creds?.refresh, creds?.metadata?.refreshToken, creds?.refreshToken]
  for (const c of candidates) {
    const s = String(c ?? "").trim()
    if (looksLikeRefreshToken(s)) return s
  }
  return ""
}

/**
 * 取当前 JWT。
 * @param {any} creds
 * @returns {string}
 */
export function tokenOf(creds) {
  const candidates = [creds?.access, creds?.key, creds?.metadata?.accessToken]
  for (const c of candidates) {
    const s = String(c ?? "").trim()
    if (looksLikeAccessToken(s)) return s
  }
  return ""
}

/**
 * 凭据的到期时刻（epoch ms）。取不到返回 0。
 *
 * `expires` 优先；没有就从 JWT 的 `exp` 推（秒 → 毫秒）。
 *
 * @param {any} creds
 * @param {() => number} [now]
 * @returns {number}
 */
export function expiryOf(creds, now = Date.now) {
  const declared = Number(creds?.expires)
  if (Number.isFinite(declared) && declared > 0) return declared
  const claims = readTokenClaims(tokenOf(creds))
  if (claims.exp) return claims.exp * 1000
  return 0
}

/**
 * 合并凭据 —— 本文件唯一的「写」操作。
 *
 * 规则：
 *   · 旧字段全部保留（这是「合并语义」的全部意义）；
 *   · `patch` 里的 undefined / null / 空串 → 视为「这次没给新值」，**不覆盖**；
 *   · `metadata` 深合并一层（loader 要的 openid/uin/skey/kind 都在里面）。
 *
 * @param {any} old 旧 creds
 * @param {any} patch 新字段
 * @returns {any} 合并后的新对象（旧对象不被修改）
 */
export function mergeCreds(old, patch) {
  const base = old && typeof old === "object" ? { ...old } : {}
  const add = patch && typeof patch === "object" ? patch : {}
  const usable = (v) => {
    if (v === undefined || v === null) return false
    if (typeof v === "string" && !v.trim()) return false
    return true
  }

  for (const [key, value] of Object.entries(add)) {
    if (key === "metadata") continue
    if (!usable(value)) continue
    base[key] = value
  }

  if (usable(add.metadata) || (old?.metadata && typeof old.metadata === "object")) {
    const nextMeta = { ...(old?.metadata && typeof old.metadata === "object" ? old.metadata : {}) }
    for (const [key, value] of Object.entries(add.metadata ?? {})) {
      if (!usable(value)) continue
      nextMeta[key] = value
    }
    if (Object.keys(nextMeta).length) base.metadata = nextMeta
  }

  return base
}

/** 续期失败但账号未必坏：返回 kept，让宿主保留账号并可稍后重试。 */
function kept(reason, code, original) {
  return mergeCreds(original, {
    signIn: "kept",
    lastRefreshAt: Date.now(),
    metadata: { lastRefreshError: { code: code || "REFRESH_FAILED", message: reason || "续期失败" } },
  })
}


/** 终局失效才 expired；其余抖动一律 kept（不伪造新 token）。 */
function refreshFailure(err, original) {
  const text = String(err?.message ?? err ?? "")
  if ((err instanceof LoginError && err.code === "EXPIRED") || FATAL_RE.test(text)) {
    const fatal = new Error(text || "登录态已失效")
    fatal.signIn = "expired"
    throw fatal
  }
  return kept(text || "续期失败", "REFRESH_FAILED", original)
}

/**
 * 续期核心（钩子和测试都走这里）。
 *
 * @param {any} creds 宿主给的账号对象
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   base?: string,
 *   force?: boolean,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<any>} **合并**后的完整 creds（永远返回对象，不会 undefined）
 */
async function refreshAccountOnce(creds, options = {}) {
  const original = creds && typeof creds === "object" ? creds : {}
  const { fetchImpl, now = Date.now, base, force = false } = options
  const kind = kindOf(original)

  // 旧链路：上游没有续期接口。原样返回 —— 不编造 expires，也不假装换了新 token。
  if (kind === "cookie") return mergeCreds(original, {})

  const session = sessionOf(original)
  const refreshToken = refreshTokenOf(original)
  const token = tokenOf(original)

  // 什么都没得续（既没 refreshToken、没 session，也没 JWT）：原样返回，让 loader 去报「未登录」。
  if (!refreshToken && !session && !token) return mergeCreds(original, {})

  if (!force && (refreshToken || session)) {
    // JWT 离到期还很远（宿主只是顺手调了一下）就不用动网络。
    // 判据见 REFRESH_LEAD_GUARD_MS 的注释：它必须明显大于宿主的 refreshLead。
    const exp = expiryOf(original, now)
    if (exp && exp - now() > REFRESH_LEAD_GUARD_MS) return mergeCreds(original, {})
  }

  try {
    // ① 官方长效 refreshToken 优先：这是唯一「过了 2 小时还能续」的凭据。
    if (refreshToken) {
      const renewed = await refreshOAuthToken(token, {
        base,
        fetchImpl,
        now,
        timeoutMs: options.timeoutMs,
        refreshToken,
      })
      return mergeCreds(original, {
        access: renewed.accessToken,
        // refreshToken 若被上游轮换就同步换掉；没轮换则保持原值（mergeCreds 会保留旧值）
        ...(renewed.refreshToken ? { refresh: renewed.refreshToken } : {}),
        expires: renewed.expiresAt,
        metadata: {
          kind: "oauth",
          expires: renewed.expiresAt,
          refreshedAt: now(),
          ...(renewed.refreshToken ? { refreshToken: renewed.refreshToken } : {}),
        },
      })
    }

    if (session) {
      const issued = await issueAccessToken({
        session,
        base: base ?? OAUTH_BASE,
        fetchImpl,
        timeoutMs: options.timeoutMs,
        now,
      })
      return mergeCreds(original, {
        access: issued.accessToken,
        expires: issued.expiresAt,
        metadata: {
          kind: "oauth",
          ot_session: session,
          expires: issued.expiresAt,
          refreshedAt: now(),
          ...(issued.userId ? { userId: issued.userId, openid: original?.metadata?.openid || issued.userId } : {}),
          ...(issued.claims?.nickname ? { nickname: issued.claims.nickname } : {}),
        },
      })
    }

    // ② 老账号（只有 2 小时 JWT、手里没有长效凭据）：只能拿 accessToken 去换。
    //   上游只在临期窗口内认这条路，过期后整条会话回收 → SESSION_EXPIRED。
    const renewed = await refreshOAuthToken(token, { base, fetchImpl, now, timeoutMs: options.timeoutMs })
    return mergeCreds(original, {
      access: renewed.accessToken,
      expires: renewed.expiresAt,
      metadata: { expires: renewed.expiresAt, refreshedAt: now() },
    })
  } catch (err) {
    // 老账号（无长效凭据）续期被拒时，只要自己这枚 JWT 还没过期就还能聊天：
    // 此时标 expired 会把好账号打死（社区 #675 里 0.1.5 修的正是这个）。
    if (!refreshToken && !session) {
      const exp = expiryOf(original, now)
      if (exp && exp > now()) {
        return kept(String(err?.message ?? err ?? "续期失败"), "SESSION_EXPIRED_UNRENEWABLE", original)
      }
    }
    return refreshFailure(err, original)
  }
}

/** 同一枚轮换 refreshToken 只允许一个刷新在飞；并发加入者共享结果。 */
const REFRESH_INFLIGHT = new Map()

const SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const LOCK_TTL_MS = 120_000

function stateDir() {
  return process.env.ORCATERM_STATE_DIR || join(homedir(), ".magpie-orcaterm")
}

function lockPath() {
  return join(stateDir(), "refresh.lock")
}

function journalPath() {
  return join(stateDir(), "refresh-journal.json")
}

function journalKeyPath() {
  return join(stateDir(), "refresh-journal.key")
}

function journalKey() {
  mkdirSync(stateDir(), { recursive: true })
  try {
    const key = readFileSync(journalKeyPath())
    if (key.length === 32) return key
  } catch {
    /* 首次运行，下面生成 */
  }
  const key = randomBytes(32)
  try {
    writeFileSync(journalKeyPath(), key, { mode: 0o600, flag: "wx" })
    return key
  } catch {
    return readFileSync(journalKeyPath())
  }
}

function sealJournal(entry) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", journalKey(), iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(entry), "utf8"), cipher.final()])
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  })
}

function openJournal(raw) {
  if (!raw || raw.v !== 1) return raw // 兼容旧版明文 journal
  const decipher = createDecipheriv("aes-256-gcm", journalKey(), Buffer.from(raw.iv, "base64"))
  decipher.setAuthTag(Buffer.from(raw.tag, "base64"))
  const text = Buffer.concat([decipher.update(Buffer.from(raw.data, "base64")), decipher.final()]).toString("utf8")
  return JSON.parse(text)
}

function readJournal() {
  try {
    const raw = JSON.parse(readFileSync(journalPath(), "utf8"))
    const entry = openJournal(raw)
    return entry && typeof entry === "object" ? entry : null
  } catch {
    return null
  }
}

function writeJournal(entry) {
  try {
    mkdirSync(stateDir(), { recursive: true })
    const tmp = `${journalPath()}.${randomUUID()}.tmp`
    writeFileSync(tmp, sealJournal(entry), { mode: 0o600 })
    renameSync(tmp, journalPath())
  } catch {
    /* journal 是恢复加速器，写失败不影响本次续期 */
  }
}

function journalCreds(original, journal) {
  return mergeCreds(original, {
    access: journal.access,
    ...(journal.refresh ? { refresh: journal.refresh } : {}),
    expires: journal.expires,
    metadata: {
      kind: "oauth",
      refreshedAt: journal.at,
      ...(journal.metadata && typeof journal.metadata === "object" ? journal.metadata : {}),
    },
  })
}

/**
 * 跨进程轮换锁 + journal。
 *
 * 进程内 Map 只能挡住同一个宿主里的并发；Magpie 应用和 CLI 同时续期时，两个进程
 * 会各消费一次轮换 refreshToken。锁内先看 journal：另一个进程刚续过就直接复用结果。
 */
async function withRefreshLock(key, fn) {
  mkdirSync(stateDir(), { recursive: true })
  const path = lockPath()
  const owner = randomUUID()
  const deadline = Date.now() + 15_000
  let held = false
  while (Date.now() < deadline) {
    try {
      const fd = openSync(path, "wx", 0o600)
      try {
        writeFileSync(fd, owner)
      } finally {
        closeSync(fd)
      }
      held = true
      break
    } catch (err) {
      if (err?.code !== "EEXIST") throw err
      try {
        if (Date.now() - statSync(path).mtimeMs > LOCK_TTL_MS) unlinkSync(path)
      } catch {
        /* 锁刚被释放 */
      }
      await SLEEP(100)
    }
  }
  if (!held) {
    const err = new Error("续期锁等待超时，请稍后重试")
    err.code = "REFRESH_LOCK_TIMEOUT"
    throw err
  }

  const heartbeat = setInterval(() => {
    try {
      const now = new Date()
      utimesSync(path, now, now)
    } catch {
      /* 锁已被释放 */
    }
  }, 30_000)
  heartbeat.unref?.()
  try {
    const journal = readJournal()
    if (
      !fn.force &&
      journal &&
      journal.key === key &&
      typeof journal.access === "string" &&
      journal.access &&
      Number(journal.expires) > Date.now() + 60_000
    ) {
      return journalCreds(fn.original, journal)
    }
    const out = await fn()
    if (out && typeof out.access === "string" && out.access) {
      writeJournal({
        key,
        access: out.access,
        refresh: out.refresh,
        expires: out.expires,
        at: Date.now(),
        metadata: out.metadata,
      })
    }
    return out
  } finally {
    clearInterval(heartbeat)
    try {
      if (readFileSync(path, "utf8") === owner) unlinkSync(path)
    } catch {
      /* 锁已被清理 */
    }
  }
}

function refreshKey(creds) {
  const material = refreshTokenOf(creds) || sessionOf(creds) || tokenOf(creds)
  if (!material) return ""
  return createHash("sha256").update(String(material)).digest("hex").slice(0, 24)
}

/**
 * 续期入口：单飞包装。
 *
 * refreshToken 是轮换型，两个并发请求各消费一次会互相作废。这里按凭据摘要合并；
 * 失败时删除 inflight，下一次调用可以重新尝试。
 */
export async function refreshAccount(creds, options = {}) {
  const original = creds && typeof creds === "object" ? creds : {}
  const kind = kindOf(original)
  if (kind === "cookie") return mergeCreds(original, {})
  const key = refreshKey(original)
  if (!key) return mergeCreds(original, {})
  const existing = REFRESH_INFLIGHT.get(key)
  if (existing) return existing
  const task = withRefreshLock(
    key,
    Object.assign(async () => refreshAccountOnce(original, options), { original, force: Boolean(options.force) }),
  )
  REFRESH_INFLIGHT.set(key, task)
  try {
    return await task
  } finally {
    if (REFRESH_INFLIGHT.get(key) === task) REFRESH_INFLIGHT.delete(key)
  }
}

/**
 * magpie 的 `auth.refresh` 钩子。
 *
 * 签名按 SPEC 是 `async (creds) => creds`。这里额外兼容「宿主传的是 getter」——
 * magpie 的 loader/usage 收 getter，refresh 收对象，历史上两种写法都出现过，
 * 认错一次的表现是 `getAuth is not a function`，续期一次都跑不起来。
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   base?: string,
 *   force?: boolean,
 * }} [options]
 * @returns {(authOrGetter: any, provider?: any) => Promise<any>}
 */
export function refreshHook(options = {}) {
  return async (authOrGetter, _provider) => {
    const creds = typeof authOrGetter === "function" ? await authOrGetter() : authOrGetter
    return refreshAccount(creds, options)
  }
}

export { FATAL_RE }
