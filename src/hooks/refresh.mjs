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
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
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
 * 取「备用钥匙」—— 另一条独立会话的轮换型 refreshToken（0.8.5）。
 *
 * 为什么有用：上游允许同一个账号并存多条微信 OAuth 会话（2026-12-24 实测：06:25 那条
 * 在 07:17 又登录一次之后仍然能换出 JWT）。主钥匙一旦因为「闲置跨过轮换窗口」被判死，
 * 备用钥匙往往还活着 —— 拿它救回来就不用让用户重扫。
 *
 * @param {any} creds
 * @returns {string}
 */
export function spareTokenOf(creds) {
  const s = String(creds?.metadata?.spareRefresh ?? "").trim()
  return looksLikeRefreshToken(s) ? s : ""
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

// ── 传输层抖动：一次 abort 不该终结整条续期链（0.8.2） ───────────────────────
//
// 2026-12-24 实测事故：access JWT 在 2026-12-22T22:55:58Z 到期；宿主在
// 2026-12-23T19:40:15Z 唯一一次调 refresh 时网络被 abort（`This operation was aborted`），
// 插件按「非终局」返回 kept，此后宿主没有重试 → 上游把整条 OAuth 会话回收，
// 再续就是 SESSION_EXPIRED（终局）→ 账号只能重扫。
// 结论：**传输层失败必须原地重试**（请求可能根本没发出去），否则一次抖动 = 永久掉线。

/** 传输层抖动（请求可能没发出去）—— 值得原地重试，不是上游拒绝。 */
const TRANSIENT_RE =
  /aborted|timed?\s?out|timeout|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|socket hang up|fetch failed|network|net::|TLS/i

/**
 * 这个错误是「网络没通」还是「上游明确拒绝」。
 *
 * 只有前者能重试：重试终局码（SESSION_EXPIRED 等）没有任何意义，还会撞节奏风控。
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isTransientAuthError(err) {
  if (!err) return false
  const code = String(err.code ?? "").toUpperCase()
  if (code === "NETWORK" || code === "REFRESH_LOCK_TIMEOUT") return true
  if (err.name === "AbortError" || err.name === "TimeoutError") return true
  return TRANSIENT_RE.test(String(err.message ?? err))
}

/**
 * 传输层失败原地重试（默认 3 次，400ms / 1200ms 退避）。
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ attempts?: number, delays?: number[] }} [options]
 * @returns {Promise<T>}
 */
export async function withTransientRetry(fn, { attempts = 3, delays = [400, 1200] } = {}) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (err) {
      last = err
      if (i === attempts - 1 || !isTransientAuthError(err)) throw err
      await SLEEP(delays[Math.min(i, delays.length - 1)] ?? 0)
    }
  }
  throw last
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
 * 这条错误是不是「上游明确拒绝」（终局），而不是「网络没通」（可重试）。
 *
 * 与 refreshFailure 同一套判据，但**不抛错** —— 多条续期路线并存时要先收集所有结果，
 * 再决定定性（session 死但 refreshToken 还活着 = 账号没死）。
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isTerminalAuthError(err) {
  if (!err) return false
  if (err instanceof LoginError && err.code === "EXPIRED") return true
  return FATAL_RE.test(String(err.message ?? err))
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
  const spareToken = spareTokenOf(original)
  const token = tokenOf(original)

  // 什么都没得续（既没 refreshToken、没 session，也没 JWT）：原样返回，让 loader 去报「未登录」。
  if (!refreshToken && !session && !token) return mergeCreds(original, {})

  if (!force && (refreshToken || session)) {
    // JWT 离到期还很远（宿主只是顺手调了一下）就不用动网络。
    // 判据见 REFRESH_LEAD_GUARD_MS 的注释：它必须明显大于宿主的 refreshLead。
    const exp = expiryOf(original, now)
    if (exp && exp - now() > REFRESH_LEAD_GUARD_MS) return mergeCreds(original, {})
  }

  // ═══ 续期路线表（0.8.3）═══
  //
  // 顺序按「耐久性」排，而不是按历史习惯：
  //   ① `__Secure-ot_session` —— **不轮换**：同一枚 session 可以无限次换 JWT，
  //      换出来的每一枚都是 2 小时，但 session 本身长期有效。⇒ 真正可以「自动续期」。
  //   ② 官方长效 refreshToken —— 轮换型：每次续都会换一枚新的，旧的在短时间后作废，
  //      所以**必须在它自己的会话窗口内续**；一旦空闲跨过窗口，上游就回 SESSION_EXPIRED 终局。
  //   ③ 老账号（只有 JWT）：只能在临期窗口内换，过期即 SESSION_EXPIRED。
  //
  // ⚠ 0.8.1 及以前是「refreshToken 优先」。那等于把耐久性最好的通道排在后面：
  //   一个同时有 session 的账号，会被轮换型凭据拖死（2026-12-24 实测事故就是这条路）。
  /** 每条路线：成功返回合并后的 creds，失败抛错（错误进 failures 供最后定性）。 */
  const sessionRoute = async () => {
    const issued = await withTransientRetry(() =>
      issueAccessToken({
        session,
        base: base ?? OAUTH_BASE,
        fetchImpl,
        timeoutMs: options.timeoutMs,
        now,
      }),
    )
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

  const refreshTokenRoute = async () => {
    const renewed = await withTransientRetry(() =>
      refreshOAuthToken(token, {
        base,
        fetchImpl,
        now,
        timeoutMs: options.timeoutMs,
        refreshToken,
      }),
    )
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

  const legacyRoute = async () => {
    const renewed = await withTransientRetry(() =>
      refreshOAuthToken(token, { base, fetchImpl, now, timeoutMs: options.timeoutMs }),
    )
    return mergeCreds(original, {
      access: renewed.accessToken,
      expires: renewed.expiresAt,
      metadata: { expires: renewed.expiresAt, refreshedAt: now() },
    })
  }

  // 备用钥匙路线（0.8.5）：主 refreshToken 被判死后，用另一条会话的 token 救回来。
  // 成功即提升为主钥匙，并清掉已经死掉的旧值。
  const spareRoute = async () => {
    const renewed = await withTransientRetry(() =>
      refreshOAuthToken(token, {
        base,
        fetchImpl,
        now,
        timeoutMs: options.timeoutMs,
        refreshToken: spareToken,
      }),
    )
    const promoted = renewed.refreshToken || spareToken
    const meta = {
      expires: renewed.expiresAt,
      refreshedAt: now(),
      refreshToken: promoted,
      spareUsedAt: now(),
    }
    meta.kind = "oauth"
    const merged = mergeCreds(original, {
      access: renewed.accessToken,
      refresh: promoted,
      expires: renewed.expiresAt,
      metadata: meta,
    })
    if (merged?.metadata && merged.metadata.spareRefresh) delete merged.metadata.spareRefresh
    return merged
  }

  const ordered = []
  if (session) ordered.push(sessionRoute)
  if (refreshToken) ordered.push(refreshTokenRoute)
  if (spareToken) ordered.push(spareRoute)
  if (!session && !refreshToken) ordered.push(legacyRoute)

  const failures = []
  for (const route of ordered) {
    try {
      return await route()
    } catch (err) {
      failures.push(err)
    }
  }

  // 全部路线失败 → 定性。
  // 老账号（无长效凭据）续期被拒时，只要自己这枚 JWT 还没过期就还能聊天：
  // 此时标 expired 会把好账号打死（社区 #675 里 0.1.5 修的正是这个）。
  const last = failures[failures.length - 1]
  if (!refreshToken && !session) {
    const exp = expiryOf(original, now)
    if (exp && exp > now()) {
      return kept(String(last?.message ?? last ?? "续期失败"), "SESSION_EXPIRED_UNRENEWABLE", original)
    }
  }

  // 只要有一条路线给出的是终局判据，就按终局处理（session 死 + refreshToken 死 = 真死了）；
  // 全是传输层抖动则 kept，等下一次心跳再来。
  const terminal = failures.find((err) => isTerminalAuthError(err))
  return refreshFailure(terminal ?? last, original)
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
  // ⚠ 0.8.3：key 从「凭据材料」改成「账号身份」。
  //
  // 为什么必须改：轮换型 refreshToken 每续一次就换一枚新的，用材料做 key 意味着
  // **续期之后 key 就变了** —— 下一个持有旧凭据的调用者（宿主内存里那份）会算出一个
  // 都没有的 key，于是跳过 journal、拿旧 refreshToken 去打上游 → INVALID_REFRESH_TOKEN
  // → 把好账号标成「需要重新登录」。改成身份 key 后，任何持有同一账号（哪怕旧凭据）
  // 的调用者都能命中 journal 里最新那枚，宿主的 refresh 会顺手把新凭据写回去。
  const meta = creds?.metadata && typeof creds.metadata === "object" ? creds.metadata : {}
  const identity = String(meta.userId ?? meta.openid ?? meta.uin ?? creds?.uid ?? creds?.accountId ?? "").trim()
  const material = identity
    ? `orcaterm:${identity}`
    : refreshTokenOf(creds) || sessionOf(creds) || tokenOf(creds)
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

// ── 请求时自愈：preflight（0.8.2） ──────────────────────────────────────────
//
// 宿主的 refresh 是**懒触发**：只在「用到这个 provider 且凭据临期」时调一次。
// 2026-12-24 的事故里，那一次恰好被网络 abort 掉，之后整晚没人再调 →
// 一个本可救活的账号变成 SESSION_EXPIRED 终局。
//
// 所以把「临期/已过期就先续一次」挪到 loader 的请求路径上：只要还有长效凭据（refreshToken /
// ot_session），每一个到来的请求都是一次自救机会；真的续不动了，就明确回 401 +
// `X-Magpie-Sign-In: expired`，让卡片提示重新登录，而不是拿死 token 去打上游换一个
// 「API 密钥无效」。
//
// ⚠ loader 没有回写宿主的入口，续出来的新 token 靠两点保持不重复消耗：
//   · 进程内 REFRESH_INFLIGHT 单飞；
//   · 跨进程 journal（withRefreshLock 里那把锁 + 加密 journal）——
//     刚续出来的凭据在 journal 里，下一次 preflight 直接命中，不再打网络。

/** 距到期多久就在请求路径上先续一次。必须 > 一次请求的准备时间，且远小于 2h 生命期。 */
export const PREFLIGHT_LEAD_MS = 90_000

/** 给 preflight 一个硬上限：续期再慢也不能把聊天请求卡死。 */
function withDeadline(promise, ms, label) {
  let timer = null
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 请求路径上的凭据自愈。
 *
 * 返回：
 *   `{ creds, renewed, expired, reason }`
 *   · `renewed` 为真 → 用返回的 creds（新 token）；
 *   · `expired` 为真 → **真的没得用了**（JWT 已过期且续期失败/终局），调用方应回 401；
 *   · 其余情况原样放行（不动网络，也不拦请求）。
 *
 * 判定「真的没得用」只看一件事：手里这枚 JWT 是否已过期。上游回终局码但本地 token
 * 还没过期时仍放行 —— 让那枚 token 用满它自己的 2 小时，比提前把好请求打死更划算。
 *
 * @param {any} creds 宿主给的账号对象
 * @param {{
 *   leadMs?: number,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   force?: boolean,
 * }} [options]
 * @returns {Promise<{ creds: any, renewed: boolean, expired: boolean, reason: string }>}
 */
export async function ensureFresh(creds, options = {}) {
  const original = creds && typeof creds === "object" ? creds : {}
  const { leadMs = PREFLIGHT_LEAD_MS, timeoutMs = 5_000, fetchImpl, now = Date.now, force = false } = options
  const pass = (extra = {}) => ({ creds: original, renewed: false, expired: false, reason: "", ...extra })

  if (kindOf(original) !== "oauth") return pass()

  const exp = expiryOf(original, now)
  // exp 未知（老账号没有 expires 也没有 exp 声明）→ 不猜，交给上游 401 分流。
  if (!exp) return pass()
  if (!force && exp - now() > leadMs) return pass()

  const before = tokenOf(original)
  let out
  try {
    // ⚠ 不带 force：让 withRefreshLock 的 journal 短路生效（另一个进程刚续过就直接复用）。
    out = await withDeadline(
      refreshAccount(original, { fetchImpl, now, timeoutMs }),
      timeoutMs + 1_500,
      "凭据续期",
    )
  } catch (err) {
    const reason = String(err?.message ?? err ?? "续期失败")
    return pass({ expired: exp <= now(), reason })
  }

  const after = tokenOf(out)
  const nextExp = expiryOf(out, now)
  if (nextExp > now()) {
    return { creds: out, renewed: Boolean(after && after !== before), expired: false, reason: "" }
  }
  const reason = String(out?.metadata?.lastRefreshError?.message ?? "续期失败")
  return pass({ expired: true, reason })
}

// ── 心跳续期：让「2 小时」变成「永远」（0.8.3）───────────────────────────────
//
// 0.8.2 把续期挪到了请求路径上（preflight），但**没人来请求就不会续**：
// 2026-12-24 的事故里，账号正是从 12-22 22:55 到期后闲置 20 小时才被发现。
// 这里补上心跳：
//   · 宿主每隔几分钟就会问一次额度（`auth.usage`，实测 quotas.json 一直在刷新），
//     顺手在这里看一眼凭据；
//   · 另外起一个自己的定时器（10 分钟一次，unref，不影响进程退出），
//     免得某个宿主版本不轮询额度就一直没人管；
//   · 距到期还有 30 分钟就续（`ORCATERM_KEEPALIVE_LEAD_MS` 可调），
//     远早于 2 小时生命期，因此轮换型凭据的会话窗口永远不会被跨过；
//   · 真正的网络请求由 `ensureFresh` → `refreshAccount` 做，跨进程锁 + 加密 journal
//     保证多宿主并发时只有一个真的去续，其余直接复用 journal。
//
// 这个心跳只影响连接续期，**不碰业务请求**：任何异常都被吞掉（额度卡片/聊天照常）。

const KEEPALIVE = { timer: null, creds: null, lastAt: 0 }

/** 调试探针（与 loader 的 debugLog 同一套开关：ORCATERM_DEBUG_FILE）。 */
function trace(line) {
  const f = process.env.ORCATERM_DEBUG_FILE
  if (!f) return
  try {
    appendFileSync(f, `[${new Date().toISOString()}] keepalive: ${line}\n`)
  } catch {
    /* 日志失败不影响续期 */
  }
}

/** 距到期多久由心跳续一次（默认 30 分钟；必须明显小于 token 生命期）。 */
export function keepAliveLeadMs() {
  const raw = Number(String(process.env.ORCATERM_KEEPALIVE_LEAD_MS ?? "").trim())
  return Number.isFinite(raw) && raw > 0 ? raw : 30 * 60_000
}

/** 心跳间隔（默认 10 分钟；下限 30 秒，避免误配成死循环）。 */
export function keepAliveIntervalMs() {
  const raw = Number(String(process.env.ORCATERM_KEEPALIVE_INTERVAL_MS ?? "").trim())
  return Number.isFinite(raw) && raw >= 30_000 ? raw : 10 * 60_000
}

/**
 * 一次心跳：只在临期时动手，其余情况光速返回。
 *
 * @param {any} [creds] 省略则用最近一次 `noteKeepAlive` 记下的凭据
 * @param {{ leadMs?: number, timeoutMs?: number, fetchImpl?: typeof fetch, now?: () => number }} [options]
 * @returns {Promise<{ action: "skipped" | "renewed" | "kept" | "expired", reason?: string }>}
 */
export async function keepAliveTick(creds, options = {}) {
  const source = creds && typeof creds === "object" ? creds : KEEPALIVE.creds
  if (!source) return { action: "skipped", reason: "no-creds" }
  const now = options.now ?? Date.now

  // 一分钟内只试一次：宿主既轮询额度又跑定时器时不要重复出网。
  if (now() - KEEPALIVE.lastAt < 60_000) return { action: "skipped", reason: "throttled" }

  const out = await ensureFresh(source, {
    leadMs: options.leadMs ?? keepAliveLeadMs(),
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    now,
  })

  if (!out.renewed && !out.expired) {
    // 没到续期窗口（或者 journal 里已有更新的凭据）→ 只更新时钟，别每 10 分钟都去试。
    KEEPALIVE.lastAt = now()
    if (out.creds && out.creds !== source) KEEPALIVE.creds = out.creds
    trace(`skipped reason=not-due lead=${options.leadMs ?? keepAliveLeadMs()}ms`)
    return { action: "skipped", reason: "not-due" }
  }

  KEEPALIVE.lastAt = now()
  if (out.renewed) KEEPALIVE.creds = out.creds
  trace(out.expired ? `expired reason=${String(out.reason).slice(0, 160)}` : "renewed")
  return out.expired ? { action: "expired", reason: out.reason } : { action: "renewed" }
}

/**
 * 记下最新凭据并（首次调用时）启动心跳定时器。
 *
 * 为什么要记凭据：定时器跑在插件宿主进程里，拿不到宿主的 `getAuth`；
 * 而额度钩子/loader 每次都会把 auth 递进来 —— 那就是心跳能看到的唯一凭据来源。
 *
 * @param {any} creds
 */
export function noteKeepAlive(creds) {
  if (creds && typeof creds === "object") KEEPALIVE.creds = creds
  if (KEEPALIVE.timer) return
  if (String(process.env.ORCATERM_KEEPALIVE ?? "1").trim() === "0") return
  const timer = setInterval(() => {
    void keepAliveTick().catch(() => {})
  }, keepAliveIntervalMs())
  timer.unref?.()
  KEEPALIVE.timer = timer
}

/** 停掉心跳（测试与宿主热重载用）。 */
export function stopKeepAlive() {
  if (KEEPALIVE.timer) clearInterval(KEEPALIVE.timer)
  KEEPALIVE.timer = null
  KEEPALIVE.creds = null
  KEEPALIVE.lastAt = 0
}

/** 测试用：当前 journal/锁使用的 key（身份优先）。 */
export function journalKeyOf(creds) {
  return refreshKey(creds)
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
    // 宿主自己来续期时，把最新凭据喂给心跳（0.8.3）：它比宿主手里的那份更靠近真相。
    noteKeepAlive(creds)
    return refreshAccount(creds, options)
  }
}

export { FATAL_RE }
