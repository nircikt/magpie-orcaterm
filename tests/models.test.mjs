// tests/models.test.mjs —— 模型表、常量、两种 models 形状
//
// 覆盖：
//   · SPEC §2 那 14 行（wire id / 展示名 / 思考 / 上下文）一个字段都不许偏
//   · canonicalModelId 吃：wire id、裸 id、展示名、厂商别名、带 provider 前缀的写法；
//     未知原样返回；空值落到 DEFAULT_MODEL
//   · displayModelId 反向；未知原样返回
//   · staticModels()（modalities 数组 + tool_call 下划线）与
//     providerModels()（capabilities.input 对象 + toolcall 无下划线）**形状不能混**
//   · 常量：CHAT_URL 带全参数、上限、裁剪阈值、限流间隔、无工具能力
//   · ICON 是 data:image/png;base64 的合法 PNG，且 ≤1MB
//   · package.json 的 magpie 元数据与源码一致
//
// 全部纯单元，不联网。跑法：node --test tests/models.test.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import {
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  BASE_V1,
  CHAT_URL,
  CAPI_URL,
  OAUTH_BASE,
  OAUTH_ORIGIN,
  OAUTH_ISSUE_URL,
  ICON,
  DEFAULT_MODEL,
  MAX_TOKENS_CAP,
  CONTEXT_CHARS_LIMIT,
  TRIM_THRESHOLD_CHARS,
  TRIM_TARGET_CHARS,
  KEEP_RECENT_MESSAGES,
  MIN_REQUEST_INTERVAL_MS,
  VISION_MODEL_IDS,
  modelSpecs,
  canonicalModelId,
  displayModelId,
  staticModels,
  providerModels,
} from "../src/context.mjs"

const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

/** SPEC §2 的表，逐行抄下来当对照（写错这里就等于把 SPEC 改了）。 */
const EXPECTED = [
  ["TokenHub/deepseek-v4-pro", "Deepseek-V4-Pro", true, 128000],
  ["TokenHub/deepseek-v4-flash", "DeepSeek-V4-Flash", false, 128000],
  ["TokenHub/deepseek-v4.1-flash-1017", "DeepSeek-V4.1-Flash", false, 128000],
  ["TokenHub/glm-5.3", "GLM-5.3", true, 200000],
  ["TokenHub/glm-5.3-flash", "GLM-5.3-Flash", false, 200000],
  ["TokenHub/glm-5.2", "GLM-5.2", false, 200000],
  ["TokenHub/kimi-k3", "Kimi-K3", false, 256000],
  ["Hunyuan3/hy3", "Hy3", true, 256000],
  ["Hunyuan3/hy4-preview", "Hy4-preview", true, 256000],
  ["Hunyuan3/hy4", "Hy4", true, 256000],
  ["Hunyuan3/hy4-flash", "Hy4-flash", true, 256000],
  ["TokenHub/minimax-m4", "Minimax-M4", true, 200000],
  ["TokenHub/kimi-k3.1-pro", "Kimi-K3.1-Pro", true, 256000],
  ["TokenHub/glm-5.4", "GLM-5.4", true, 200000],
]

test("模型表 = SPEC §2 的 14 行，一字不差", () => {
  const specs = modelSpecs()
  assert.equal(specs.length, EXPECTED.length, "模型数必须与 SPEC 表一致")
  assert.deepEqual(
    specs.map((s) => [s.id, s.name, s.thinking, s.context]),
    EXPECTED,
  )
  for (const spec of specs) {
    assert.ok(Array.isArray(spec.aliases) && spec.aliases.length > 0, `${spec.id} 必须有别名`)
    assert.ok(spec.id.includes("/"), `${spec.id} 必须带命名空间前缀，否则上游回 LLM(x) is not loaded`)
  }
})

test("模型展示名带官方倍率（rainbow 2026-12-17）", () => {
  const byId = new Map(modelSpecs().map((s) => [s.id, s]))
  assert.equal(byId.get("TokenHub/deepseek-v4-pro").displayName, "Deepseek-V4-Pro · x0.31")
  assert.equal(byId.get("TokenHub/deepseek-v4.1-flash-1017").displayName, "DeepSeek-V4.1-Flash · x0.06")
  assert.equal(byId.get("TokenHub/glm-5.3").displayName, "GLM-5.3 · x0.77")
  assert.equal(byId.get("TokenHub/glm-5.3-flash").displayName, "GLM-5.3-Flash · x0.08")
  assert.equal(byId.get("TokenHub/kimi-k3").displayName, "Kimi-K3 · x1.61")
  assert.equal(byId.get("Hunyuan3/hy3").displayName, "Hy3 · 免费")
  assert.equal(byId.get("Hunyuan3/hy4-preview").displayName, "Hy4-preview · 免费")
  assert.equal(byId.get("Hunyuan3/hy4").displayName, "Hy4 · x0.32")
  assert.equal(byId.get("Hunyuan3/hy4-flash").displayName, "Hy4-flash · x0.03")
  assert.equal(byId.get("TokenHub/minimax-m4").displayName, "Minimax-M4 · x0.32")
  assert.equal(byId.get("TokenHub/kimi-k3.1-pro").displayName, "Kimi-K3.1-Pro · x1.14")
  assert.equal(byId.get("TokenHub/glm-5.4").displayName, "GLM-5.4 · x0.77")
  assert.match(byId.get("TokenHub/deepseek-v4-flash").displayName, /倍率未公开/)
  assert.match(byId.get("TokenHub/glm-5.2").displayName, /倍率未公开/)
})

test("modelSpecs() 返回快照：改返回值不影响真表", () => {
  const a = modelSpecs()
  a[0].name = "tampered"
  a[0].aliases.push("tampered-alias")
  const b = modelSpecs()
  assert.equal(b[0].name, "Deepseek-V4-Pro")
  assert.equal(canonicalModelId("tampered-alias"), "tampered-alias", "别名表不能被调用方污染")
})

test("常量：对话 URL 必须带全参数（csrfCode 空值也要带）", () => {
  assert.equal(PROVIDER, "orcaterm")
  assert.equal(
    CHAT_URL,
    "https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true",
  )
  assert.ok(CHAT_URL.includes("csrfCode="), "csrfCode 即使是空值也要带")
  assert.ok(CHAT_URL.includes("sseresume=true"), "sseresume 影响服务端会话恢复")
  assert.equal(BASE_V1, "https://lightai.cloud.tencent.com/assistant")
  assert.equal(CAPI_URL, "https://api.orcaterm.cloud.tencent.com/cgi/api")
  assert.equal(OAUTH_BASE, "https://orcaterm.com")
  assert.equal(OAUTH_ORIGIN, "https://orcaterm.com")
  assert.equal(OAUTH_ISSUE_URL, "https://orcaterm.com/cgi/api?action=OAuthIssueAccessToken")
  assert.equal(SDK, undefined, "magpie 内置 OpenAI SDK：留空")
  assert.equal(DEFAULT_MODEL, "TokenHub/deepseek-v4-flash")
  assert.equal(MAX_TOKENS_CAP, 8096)
  assert.equal(CONTEXT_CHARS_LIMIT, 200_000)
  assert.equal(TRIM_THRESHOLD_CHARS, 200_000)
  assert.equal(TRIM_TARGET_CHARS, 100_000)
  assert.equal(KEEP_RECENT_MESSAGES, 8)
  assert.equal(MIN_REQUEST_INTERVAL_MS, 6000, "10 次/分钟 → 6000ms")
})

test("工具能力：两种 models 形状都明确声明 false，且不存在工具桥", () => {
  for (const model of Object.values(staticModels())) {
    assert.equal(model.tool_call, false)
  }
  for (const model of Object.values(providerModels())) {
    assert.equal(model.capabilities.toolcall, false)
  }
})

test("ICON 是合法的 data:image/* data URI，且 ≤1MB", () => {
  // magpie 的 ownIcon 只要求 https:// 或 data:image/ 开头；PNG 与 SVG 都收。
  // 现在用的是官网 favicon（SVG，矢量、6KB），比 PNG 更清晰，所以断言放宽到两种。
  assert.match(ICON, /^data:image\/(svg\+xml|png);base64,/, "图标必须是 data:image/*（svg 或 png）")
  const b64 = ICON.replace(/^data:image\/[^;]+;base64,/, "")
  const bytes = Buffer.from(b64, "base64")
  assert.ok(bytes.length > 0, "base64 要能解出字节")
  assert.ok(bytes.length <= 1024 * 1024, "≤1MB")

  if (ICON.startsWith("data:image/png;base64,")) {
    assert.deepEqual(
      [...bytes.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "PNG 文件头",
    )
    // 尺寸写在 IHDR 里：宽高各 4 字节，大端
    assert.equal(bytes.readUInt32BE(16), 64)
    assert.equal(bytes.readUInt32BE(20), 64)
  } else {
    const svg = bytes.toString("utf8")
    assert.ok(svg.trimStart().startsWith("<svg"), "SVG 必须以 <svg 开头")
    assert.ok(svg.includes("viewBox="), "SVG 要有 viewBox，缩放才不会糊")
  }
})

test("canonicalModelId：wire id / 裸 id / 展示名 / 别名 / provider 前缀 都归一到 wire id", () => {
  const wire = "TokenHub/glm-5.3"
  assert.equal(canonicalModelId(wire), wire)
  assert.equal(canonicalModelId("glm-5.3"), wire)
  assert.equal(canonicalModelId("GLM-5.3"), wire)
  assert.equal(canonicalModelId("glm"), wire)
  assert.equal(canonicalModelId("  glm-5.3  "), wire, "前后空白要吃掉")
  assert.equal(canonicalModelId("orcaterm/TokenHub/glm-5.3"), wire, "magpie 路由会带 provider 前缀")
  assert.equal(canonicalModelId("orcaterm/glm"), wire)

  // 每个模型都能用自己的展示名和裸 id 找回 wire id
  for (const [id, name] of EXPECTED) {
    assert.equal(canonicalModelId(name), id)
    assert.equal(canonicalModelId(name.toLowerCase()), id)
    assert.equal(canonicalModelId(id.split("/")[1]), id)
  }

  // 厂商别名（SPEC §2 点名的五个）
  assert.equal(canonicalModelId("deepseek"), "TokenHub/deepseek-v4-pro")
  assert.equal(canonicalModelId("glm"), "TokenHub/glm-5.3")
  assert.equal(canonicalModelId("kimi"), "TokenHub/kimi-k3")
  assert.equal(canonicalModelId("moonshot"), "TokenHub/kimi-k3")
  assert.equal(canonicalModelId("hunyuan"), "Hunyuan3/hy3")
})

test("canonicalModelId：未知原样返回；空值落 DEFAULT_MODEL", () => {
  assert.equal(canonicalModelId("gpt-5"), "gpt-5", "未知模型不猜，原样透传")
  assert.equal(canonicalModelId("Qwen3"), "Qwen3", "已知厂商的旧 id 也不归一（SPEC：不暴露）")
  assert.equal(canonicalModelId("deepseek-reasoner"), "deepseek-reasoner")
  assert.equal(canonicalModelId("kimi-latest"), "kimi-latest")
  assert.equal(canonicalModelId("hunyuan-turbos"), "hunyuan-turbos")
  assert.equal(canonicalModelId(""), DEFAULT_MODEL)
  assert.equal(canonicalModelId("   "), DEFAULT_MODEL)
  assert.equal(canonicalModelId(undefined), DEFAULT_MODEL)
  assert.equal(canonicalModelId(null), DEFAULT_MODEL)
})

test("displayModelId：反向映射；未知原样返回", () => {
  const specs = modelSpecs()
  for (const [id, name] of EXPECTED) {
    const label = specs.find((s) => s.name === name).displayName
    assert.equal(displayModelId(id), label)
    assert.equal(displayModelId(name), label)
  }
  assert.equal(displayModelId("glm"), "GLM-5.3 · x0.77", "别名也能反查到展示名")
  assert.equal(displayModelId("glm-5.3"), "GLM-5.3 · x0.77")
  assert.equal(displayModelId("gpt-5"), "gpt-5")
  assert.equal(
    displayModelId(""),
    "DeepSeek-V4-Flash · 倍率未公开 · 已下架",
    "空值 → 默认模型的展示名",
  )
})

test("staticModels()：config 形状（modalities 数组 + tool_call 下划线）", () => {
  const models = staticModels()
  const specs = modelSpecs()
  const label = (name) => specs.find((s) => s.name === name).displayName
  assert.deepEqual(Object.keys(models).sort(), EXPECTED.map(([, name]) => label(name)).sort())

  for (const [id, name, thinking, context] of EXPECTED) {
    const spec = specs.find((s) => s.name === name)
    const m = models[spec.displayName]
    assert.ok(m, `${name} 必须存在（config.models 为空 = 未登录时列表里 0 个模型）`)
    assert.equal(m.id, spec.displayName)
    assert.equal(m.name, spec.displayName)
    assert.equal(m.rate, spec.rate)
    assert.equal(m.apiId, id, "apiId 才是发给上游的 wire id")
    assert.equal(m.reasoning, thinking)
    assert.equal(m.tool_call, false, "config 形状用 tool_call（下划线）")
    // 收图能力按白名单：只有实测能读图的模型才 true（见 context.mjs 的 VISION_MODEL_IDS）
    const vision = VISION_MODEL_IDS.has(id)
    assert.equal(m.attachment, vision, `${name} 的 attachment`)
    assert.deepEqual(
      m.modalities,
      { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
      "modalities 的 input/output 是数组",
    )
    assert.equal(m.limit.context, context)
    assert.equal(m.limit.output, MAX_TOKENS_CAP, "output 声明上游硬上限，不要虚报")
    // 形状不能混：config 形状里没有 capabilities
    assert.equal(m.capabilities, undefined)
  }
})

test("providerModels()：provider.models 形状（capabilities.input 对象 + toolcall 无下划线）", () => {
  const models = providerModels()
  const specs = modelSpecs()
  const label = (name) => specs.find((s) => s.name === name).displayName
  assert.deepEqual(Object.keys(models).sort(), EXPECTED.map(([, name]) => label(name)).sort())

  for (const [id, name, thinking, context] of EXPECTED) {
    const spec = specs.find((s) => s.name === name)
    const m = models[spec.displayName]
    assert.equal(m.id, spec.displayName)
    assert.equal(m.name, spec.displayName)
    assert.equal(m.rate, spec.rate)
    assert.equal(m.api.id, id, "api.id 必须是 wire id，漏了 magpie 会拿展示名当模型 id")
    assert.equal(m.api.url, BASE_V1)
    assert.equal(m.status, "active")
    assert.equal(m.capabilities.reasoning, thinking)
    const canSee = VISION_MODEL_IDS.has(id)
    assert.equal(m.capabilities.attachment, canSee, `${name} 的 attachment`)
    assert.equal(m.capabilities.toolcall, false, "provider 形状用 toolcall（无下划线）；上游不执行工具")
    assert.deepEqual(m.capabilities.input, {
      text: true,
      image: canSee,
      audio: false,
      video: false,
      pdf: false,
    }, "五个模态键必须写全，漏一个等于「厂商未表态」")
    assert.deepEqual(
      m.capabilities.output,
      { text: true, image: false, audio: false, video: false, pdf: false },
      "输出模态同样五个键写全：漏一个等于「厂商未表态」",
    )
    // 官方已结束限时免费，模型不再标 free；倍率以 OrcaTerm 模型选择列表为准
    assert.equal(m.free, undefined, `${name} 不再标免费`)
    assert.equal(m.variants, undefined, "不编造 variants")
    assert.equal(m.capabilities.rate, undefined, "不编造 rate")
    assert.equal(m.capabilities.cost, undefined, "不编造 cost")
    assert.equal(m.limit.context, context)
    assert.equal(m.limit.output, MAX_TOKENS_CAP)
    // 形状不能混：provider 形状里没有 modalities / tool_call
    assert.equal(m.modalities, undefined)
    assert.equal(m.tool_call, undefined)
  }

  // SDK 留空 → 不该出现 api.npm
  assert.equal(models[label("GLM-5.3")].api.npm, undefined)
})

test("两套 models 形状互不干扰（每次调用都是新对象）", () => {
  const a = staticModels()
  const glm = modelSpecs().find((s) => s.name === "GLM-5.3").displayName
  a[glm].limit.context = 1
  assert.equal(staticModels()[glm].limit.context, 200000)

  const b = providerModels()
  const hy3 = modelSpecs().find((s) => s.name === "Hy3").displayName
  b[hy3].capabilities.toolcall = true
  assert.equal(providerModels()[hy3].capabilities.toolcall, false)
})

test("package.json 的 magpie 元数据与源码一致", () => {
  assert.equal(PKG.name, "magpie-orcaterm")
  assert.equal(PKG.type, "module")
  assert.ok(PKG.magpie, "package.json 必须有 magpie 段")
  assert.equal(PKG.magpie.name, PROVIDER_NAME, "卡片标题必须和 PROVIDER_NAME 一致")
  assert.ok(String(PKG.magpie.icon).startsWith("data:"), "magpie.icon 必须是 data URI")
  assert.equal(typeof PKG.magpie.maxConcurrency, "number")
  // 模型数 = 14 是 check.mjs 的硬断言，这里先卡住
  assert.equal(Object.keys(PKG.magpie.options ?? {}).length, 0)
  assert.equal(modelSpecs().length, EXPECTED.length)
})

test("上下文声明：默认用每模型实测值，ORCATERM_CONTEXT_TOKENS 可统一覆盖", async () => {
  const { declaredContext } = await import("../src/context.mjs")
  assert.equal(declaredContext({ context: 128000 }, 0), 128000, "不覆盖时用模型自己的值")
  assert.equal(declaredContext({ context: 128000 }, 200000), 200000, "覆盖优先")
  assert.equal(declaredContext({}, 0), 0, "缺 context 时给 0，不要编")
  // 三个家族的实测值必须与参考实现一致（ref-orcaterm/index.mjs 的 MODEL_SPECS）
  const stat = staticModels()
  const label = (name) => modelSpecs().find((s) => s.name === name).displayName
  assert.equal(stat[label("Deepseek-V4-Pro")].limit.context, 128000)
  assert.equal(stat[label("GLM-5.3")].limit.context, 200000)
  assert.equal(stat[label("Kimi-K3")].limit.context, 256000)
})
