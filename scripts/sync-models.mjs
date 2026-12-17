#!/usr/bin/env node
// 官方模型/倍率漂移检测。
//
//   node scripts/sync-models.mjs            # 对比官方 rainbow 与本地 SPECS
//   node scripts/sync-models.mjs --write    # 官方表变化时更新 scripts/model-rates.json
//
// 只比较插件对外暴露的 wire id；官方的旧别名（weight=0 / 下架）不强制进插件。
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { modelSpecs, VISION_MODEL_IDS } from "../src/context.mjs"
import { httpFetch } from "../src/net.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const BASELINE = join(HERE, "model-rates.json")
const WRITE = process.argv.includes("--write")
const URL = process.env.ORCATERM_RAINBOW_URL || "https://dnspod.cloud.tencent.com/ajax/rainbow?action=getRainbowConfig"
const GROUP = "orcaterm.内置模型"

async function fetchRows() {
  const res = await httpFetch(URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app: "ai", groups: [GROUP], options: { enableEnv: 1 } }),
    timeoutMs: 15_000,
    retry: false,
  })
  const json = JSON.parse(await res.text())
  const group = json?.data?.find((entry) => entry.group === GROUP)
  if (!group || !Array.isArray(group.rows)) throw new Error("rainbow 返回里没有内置模型表")
  return { version: group.versionName || "", rows: group.rows }
}

const current = readFileSync(BASELINE, "utf8")
const base = JSON.parse(current)
const { version, rows } = await fetchRows()
const official = new Map()
for (const row of rows) {
  if (!row.model) continue
  official.set(row.model, {
    rate: row.priceRate === "" ? null : Number(row.priceRate),
    vision: String(row.supportImg) === "1",
    weight: Number(row.weight) || 0,
  })
}

const changes = []
const known = new Set(modelSpecs().map((spec) => spec.id))
for (const [model, row] of official) {
  if (row.weight > 0 && !known.has(model)) changes.push(`${model}: 官方新增主力模型（插件未暴露）`)
}
for (const spec of modelSpecs()) {
  const row = official.get(spec.id)
  const saved = base.models?.[spec.id]
  if (!row) {
    if (!spec.deprecated) changes.push(`${spec.id}: 官方当前表已没有该模型`)
    continue
  }
  if (saved && saved.rate !== row.rate) changes.push(`${spec.id}: 倍率 ${saved.rate} → ${row.rate}`)
  if (saved && saved.vision !== row.vision) changes.push(`${spec.id}: 图片 ${saved.vision} → ${row.vision}`)
  if (spec.rate !== row.rate) changes.push(`${spec.id}: 源码倍率 ${spec.rate} → 官方 ${row.rate}`)
  if (VISION_MODEL_IDS.has(spec.id) !== row.vision) {
    changes.push(`${spec.id}: 源码图片能力 ${VISION_MODEL_IDS.has(spec.id)} → 官方 ${row.vision}`)
  }
}

if (WRITE) {
  const models = {}
  for (const spec of modelSpecs()) {
    const row = official.get(spec.id)
    models[spec.id] = row
      ? { rate: row.rate, vision: row.vision, deprecated: Boolean(spec.deprecated) }
      : { rate: null, vision: false, deprecated: true }
  }
  writeFileSync(BASELINE, JSON.stringify({ ...base, version, models }, null, 2) + "\n")
  console.log(`已更新 ${BASELINE}（${version}）`)
  process.exit(0)
}

if (changes.length) {
  console.log(`发现 ${changes.length} 处模型/倍率漂移（官方 ${version || "unknown"}）：`)
  for (const line of changes) console.log(`  - ${line}`)
  process.exit(1)
}
console.log(`模型/倍率无漂移（官方 ${version || "unknown"}）`)
