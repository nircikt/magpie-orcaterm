// 发布门：把「发布到 GitHub / 推到 magpie」之前最容易漏的七件事变成可执行检查。
// 用法：node scripts/verify-release.mjs [root] [tag] [spec]
import { readFileSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(process.argv[2] ?? ".")
const tag = (process.argv[3] ?? "").trim()
const spec = (process.argv[4] ?? "").trim()
const read = (p) => readFileSync(join(root, p), "utf8")
const pkg = JSON.parse(read("package.json").replace(/^\uFEFF/, ""))

const results = []
const ok = (name, pass, note = "") => results.push({ name, pass: Boolean(pass), note })

// 1) 版本四处一致：package / README / CHANGELOG / registry
const readme = read("README.md")
const changelog = read("CHANGELOG.md")
const registry = JSON.parse(read("registry-entry.json").replace(/^\uFEFF/, ""))
ok("① 版本四处一致", pkg.version && readme.includes(`\`${pkg.version}\``) && changelog.includes(`## ${pkg.version}`) && registry.version === pkg.version,
  `package=${pkg.version} registry=${registry.version}`)

// 2) 交付骨架齐全
const required = ["index.mjs", "src", "tests", "scripts", "README.md", "CHANGELOG.md", "SPEC.md", "INTEGRATION.md", "LICENSE", "registry-entry.json", ".github/workflows/ci.yml"]
ok("② 交付骨架齐全", required.every((p) => existsSync(join(root, p))), required.filter((p) => !existsSync(join(root, p))).join(","))

// 3) 契约字段：magpie.name / maxConcurrency / auth.methods prompts / refreshLead
const auth = read("src/auth.mjs")
const methods = read("src/hooks/methods.mjs")
const leadMatch = auth.match(/REFRESH_LEAD_MS\s*=\s*(\d+)\s*\*\s*60_000/)
const guardMatch = read("src/hooks/refresh.mjs").match(/REFRESH_LEAD_GUARD_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/)
const leadMin = Number(leadMatch?.[1] ?? 0)
const guardMin = Number(guardMatch?.[1] ?? 0)
ok("③ magpie 契约字段", pkg.magpie?.name === "orcaterm" && pkg.magpie?.maxConcurrency === 1 && leadMin > 0 && leadMin <= 90 && guardMin > leadMin && /type:\s*"api"[\s\S]*?prompts:/.test(methods) && /type:\s*"password"/.test(methods),
  `lead=${leadMin}min guard=${guardMin}min（guard 必须 > lead，否则到点那次会被自己的新鲜度短路）; cookie prompt=${/type:\s*"password"/.test(methods)}`)

// 4) 错误分流：终局码 + 429 优先 + retry-after
const errors = read("src/errors.mjs")
const loader = read("src/hooks/loader.mjs")
ok("④ 错误分流", ["SESSION_EXPIRED", "INVALID_REFRESH_TOKEN", "OAUTH_SESSION_REQUIRED", "TOKEN_EXPIRED"].every((s) => errors.includes(s)) && /!limited/.test(loader) && /retry-after/i.test(loader) && !/for\s*\(let attempt/.test(loader) && /ORCATERM_STREAM_IDLE_MS/.test(loader))

// 5) refresh 语义：JWT 排除 / refreshToken 分流 / kept / terminal
const refresh = read("src/hooks/refresh.mjs")
const wechat = read("src/login/wechat.mjs")
ok("⑤ refresh 语义", /!looksLikeAccessToken\(s\)/.test(refresh) && /looksLikeRefreshToken\(s\)/.test(refresh) && /client:\s*"desktop"/.test(wechat) && /\{ refreshToken: rt \}/.test(wechat) && /signIn:\s*"kept"/.test(refresh) && /fatal\.signIn\s*=\s*"expired"/.test(refresh) && !/REFRESH_LEAD_GUARD_MS\s*=\s*60\s*\*/.test(refresh),
  `长效 refreshToken 链路=${/client:\s*"desktop"/.test(wechat)}`)

// 6) 源码编码干净（与 check.mjs 同规则，这里做发布前复核）
const exts = /\.(mjs|js|json|md|yml|yaml|html|css)$/i
const stack = [root]
const files = []
while (stack.length) {
  const dir = stack.pop()
  for (const e of (await import("node:fs")).readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue
    const p = join(dir, e.name)
    if (e.isDirectory()) stack.push(p)
    else if (exts.test(e.name)) files.push(p)
  }
}
const dirty = files.filter((p) => {
  const t = readFileSync(p, "utf8")
  return t.includes("\uFFFD") || [...t].some((ch) => { const c = ch.charCodeAt(0); return c < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r" })
})
ok("⑥ 源码编码干净", dirty.length === 0, dirty.map((p) => p.slice(root.length)).join(","))

// 7) tag/spec 对齐（没给就记 skip，不算失败）
const tagOk = tag ? tag.replace(/^v/, "") === pkg.version : null
const specOk = spec ? spec === `github:nircikt/magpie-orcaterm` || spec.startsWith(`github:nircikt/magpie-orcaterm#`) : null
ok("⑦ tag/spec 对齐", tagOk !== false && specOk !== false, tag ? `tag=${tag} spec=${spec || "(skip)"}` : "未提供 tag/spec，跳过对齐")

let fail = 0
for (const r of results) {
  if (r.pass === false) fail += 1
  console.log(`  ${r.pass === true ? "✓" : r.pass === null ? "·" : "✗"} ${r.name}${r.note ? ` — ${r.note}` : ""}`)
}
console.log(`\n  发布门：${results.length - fail}/${results.length} 通过\n`)
process.exit(fail ? 1 : 0)
