#!/usr/bin/env node
// 装「备用钥匙」：把另一条微信会话的轮换型 refreshToken 写进
// ~/.config/magpie/plugin-auth.json 的 metadata.spareRefresh。
//
// 用法：
//   node scripts/arm-spare.mjs <refreshToken>            # 直接给一枚（会先验证它活着）
//   node scripts/arm-spare.mjs --from-backup <bak 文件>   # 从 magpie 的 plugin-auth.json.bak-* 里取
//   node scripts/arm-spare.mjs --show                     # 只看现在有没有装
//
// 为什么需要它：上游允许同一账号并存多条 OAuth 会话（2026-12-24 实测）。主钥匙因
// 「闲置跨过轮换窗口」被判死时，备用钥匙往往还活着 —— 续期会自动降级到它，不用重扫。
import { readFileSync, writeFileSync, copyFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const authPath = process.env.ORCATERM_AUTH_FILE || join(homedir(), ".config", "magpie", "plugin-auth.json")
const { refreshOAuthToken } = await import("../src/login/wechat.mjs")
const { looksLikeRefreshToken } = await import("../src/login/cookie.mjs").catch(() => ({ looksLikeRefreshToken: null }))

const argv = process.argv.slice(2)
const readAuth = () => JSON.parse(readFileSync(authPath, "utf8"))
const mask = (s) => `${String(s).slice(0, 8)}…(${String(s).length})`

if (argv.includes("--show")) {
  const e = readAuth().orcaterm ?? {}
  const sp = e?.metadata?.spareRefresh
  console.log(sp ? `备用钥匙已装：${mask(sp)}` : "备用钥匙：未装")
  process.exit(0)
}

let candidate = ""
const fromIdx = argv.indexOf("--from-backup")
if (fromIdx >= 0) {
  const file = argv[fromIdx + 1]
  if (!file) throw new Error("--from-backup 后面要给文件路径")
  const bak = JSON.parse(readFileSync(file, "utf8")).orcaterm ?? {}
  candidate = String(bak.refresh || bak?.metadata?.refreshToken || "")
} else {
  candidate = String(argv[0] || "")
}
candidate = candidate.trim()
if (!candidate) throw new Error("没有拿到候选 token：给一个值，或 --from-backup <文件>")
if (looksLikeRefreshToken && !looksLikeRefreshToken(candidate)) {
  throw new Error(`这不像轮换型 refreshToken（期望 <uuid>.<n>.<43 字符>），实际长度 ${candidate.length}`)
}

const auth = readAuth()
const cur = auth.orcaterm ?? {}
if (String(cur.refresh || "") === candidate) throw new Error("候选就是当前主钥匙，装成备用没有意义")

// 验活：轮换一次。成功 → 上游认可它，并且我们拿到的是新的那一枚。
const renewed = await refreshOAuthToken("", { refreshToken: candidate })
const fresh = renewed.refreshToken || candidate
console.log(`候选钥匙活着 ✓ 换出 JWT（${String(renewed.accessToken).length} 字符），备用钥匙用轮换后的那一枚 ${mask(fresh)}`)

copyFileSync(authPath, `${authPath}.bak-armspare-${Date.now()}`)
const meta = { ...(cur.metadata || {}) }
meta.spareRefresh = fresh
meta.spareArmedAt = Date.now()
auth.orcaterm = Object.assign({}, cur, {
metadata: meta,
})
writeFileSync(`${authPath}.tmp`, JSON.stringify(auth, null, 2))
writeFileSync(authPath, JSON.stringify(auth, null, 2))
console.log(`已写入 ${authPath} → metadata.spareRefresh（主钥匙不变：${mask(cur.refresh)}）`)