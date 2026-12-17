#!/usr/bin/env node
// 一键把本插件的 14 个模型都加入 Magpie 路由池。
//
//   node scripts/expose-all.mjs          # 只打印命令
//   node scripts/expose-all.mjs --yes    # 真正执行 magpie provider models
import { spawnSync } from "node:child_process"

import { modelSpecs } from "../src/context.mjs"

const run = process.argv.includes("--yes")
const magpie = process.platform === "win32" ? "magpie.com" : "magpie"
for (const spec of modelSpecs()) {
  const args = ["provider", "models", "orcaterm", `+${spec.displayName}`]
  if (!run) {
    console.log(`magpie ${args.join(" ")}`)
    continue
  }
  const res = spawnSync(magpie, args, { stdio: "inherit" })
  if (res.status !== 0) process.exit(res.status ?? 1)
}
if (run) console.log(`已暴露 ${modelSpecs().length} 个 orcaterm 模型`)
