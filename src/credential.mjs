// src/credential.mjs —— 凭据形状/鉴权头的唯一解析层
//
// loader 与 usage 以前各有一份 parseCookiePair / credentialOf，注释说“文件白名单
// 不许新建共享模块”。这个理由不成立：插件可以按需增加 src/*.mjs。两处复制一旦漂移，
// 聊天和额度会使用不同的凭据口径，最难排查。

import { createHash } from "node:crypto"

/**
 * 上游 cookie 串 → `{ uin, skey, p_uin, p_skey }`。
 * 认 `;` / `&` / 空白分隔，p_uin/p_skey 可兜底。
 */
export function parseCookiePair(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  const out = { uin: "", skey: "", p_uin: "", p_skey: "" }
  for (const part of text.split(/[;&\s]+/)) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim().toLowerCase()
    const value = part.slice(eq + 1).trim()
    if (key === "uin") out.uin = value
    else if (key === "skey") out.skey = value
    else if (key === "p_uin") out.p_uin = value
    else if (key === "p_skey") out.p_skey = value
  }
  if (!out.uin && out.p_uin) out.uin = out.p_uin
  if (!out.skey && out.p_skey) out.skey = out.p_skey
  return out.uin || out.skey ? out : null
}

/** JWT 一律 `eyJ` 开头（base64url 的 `{"`）。 */
export function looksLikeJwt(value) {
  return /^eyJ[\w-]*\./.test(String(value ?? ""))
}

/** 账号分桶 key：稳定、不落明文。 */
export function bucketKey(kind, material) {
  return createHash("sha256").update(`${kind}:${String(material ?? "")}`).digest("hex").slice(0, 16)
}

/**
 * creds → 归一凭据；一个可用字段都没有 → null（= 未登录）。
 *
 * 形状：
 *   { type:"success", access, refresh, expires, accountId, uid,
 *     metadata: { kind:"oauth"|"cookie", openid?, uin?, skey? } }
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

/** 归一凭据 → 上游鉴权头。cookie 链路必须 uin + skey 成对且都真实。 */
export function authHeaders(cred) {
  if (!cred) return {}
  if (cred.kind === "oauth") return { authorization: `Bearer ${cred.token}` }
  const parts = [`uin=${cred.uin}`, `skey=${cred.skey}`]
  if (cred.p_skey) parts.push(`p_skey=${cred.p_skey}`)
  if (cred.p_uin) parts.push(`p_uin=${cred.p_uin}`)
  return { cookie: parts.join("; ") }
}

/** 腾讯的 skey 派生 csrf：djb2 后取低 31 位。 */
export function csrfCode(skey) {
  const text = String(skey ?? "")
  if (!text) return ""
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0
  return String(h & 0x7fffffff)
}

